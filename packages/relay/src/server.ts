/* Wires the store, the routes and node:http together. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { systemNow, type Now } from "./clock.ts";
import type { RelayConfig } from "./config.ts";
import { RelayError } from "./errors.ts";
import { createRateLimiter } from "./http/rate-limit.ts";
import { applyBaseHeaders, refuseSocket, sendError } from "./http/respond.ts";
import { createRouter } from "./http/router.ts";
import { createLog, type Log } from "./log.ts";
import { bodyRoutes } from "./routes/bodies.ts";
import { deleteRoutes } from "./routes/delete.ts";
import { groupRoutes } from "./routes/groups.ts";
import { headerRoutes } from "./routes/headers.ts";
import type { RelayContext } from "./services/context.ts";
import { purgeNonces } from "./services/nonce-service.ts";
import { openStore } from "./services/store.ts";

export interface RunningRelay {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

export interface RelayDeps {
  readonly now?: Now;
  readonly log?: (line: string) => void;
}

const HEADERS_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 60_000;
const PURGE_EVERY_MS = 60_000;
const CLOSE_GRACE_MS = 5_000;

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

function createHttpServer(handle: Handler): { server: Server; inFlight: Set<Promise<void>> } {
  const inFlight = new Set<Promise<void>>();
  const server = createServer({ requireHostHeader: false }, (req, res) => {
    applyBaseHeaders(res);
    const running = handle(req, res).catch(() => void res.destroy());
    inFlight.add(running);
    void running.finally(() => inFlight.delete(running));
  });
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.on("checkExpectation", (_req, res: ServerResponse) => {
    applyBaseHeaders(res);
    sendError(res, new RelayError("invalid-request", "Unsupported Expect header"), 417);
  });
  server.on("clientError", (error: NodeJS.ErrnoException, socket) => {
    refuseSocket(socket, error.code === "ERR_HTTP_REQUEST_TIMEOUT" ? 408 : 400);
  });
  return { server, inFlight };
}

function listen(server: Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host, port }, () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

async function closeServer(server: Server, inFlight: ReadonlySet<Promise<void>>): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  const force = setTimeout(() => server.closeAllConnections(), CLOSE_GRACE_MS);
  await closed;
  clearTimeout(force);
  await Promise.allSettled([...inFlight]); // the database closes only after the last handler
}

/** The purge of expired nonces and rate windows. A failure is logged and tried again next time. */
function startPurge(purge: () => void, log: Log): NodeJS.Timeout {
  return setInterval(() => {
    try {
      purge();
    } catch (error) {
      log("warn", "purge failed", { errName: error instanceof Error ? error.name : "unknown" });
    }
  }, PURGE_EVERY_MS).unref();
}

export async function startRelay(config: RelayConfig, deps: RelayDeps = {}): Promise<RunningRelay> {
  const now = deps.now ?? systemNow;
  const log = createLog(config.logLevel, deps.log ?? ((line) => void process.stdout.write(`${line}\n`)), now);
  const { db, blobs } = await openStore(config.dataDir, now);
  const context: RelayContext = { ...config, db, blobs, now };
  const limiter = createRateLimiter(config.requestsPerMinute, now);
  const routes = [groupRoutes, headerRoutes, deleteRoutes, bodyRoutes].flatMap((build) => build(context));
  const { server, inFlight } = createHttpServer(createRouter(routes, { ...context, limiter, log }));
  let port: number;
  try {
    port = await listen(server, config.host, config.port);
  } catch (error) {
    db.close();
    throw error;
  }
  server.on("error", (error) => log("error", "server error", { errName: error.name }));
  const timer = startPurge(() => {
    purgeNonces(db, now());
    limiter.prune();
  }, log);
  const host = config.host.includes(":") ? `[${config.host}]` : config.host;
  let closing: Promise<void> | undefined;
  return {
    url: `http://${host}:${port}`,
    port,
    close: () =>
      (closing ??= (async () => {
        clearInterval(timer);
        await closeServer(server, inFlight);
        db.close();
      })()),
  };
}
