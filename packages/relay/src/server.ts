/* Wires the store, the routes and node:http together. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { systemNow, type Now } from "./clock.ts";
import type { RelayConfig } from "./config.ts";
import { RelayError } from "./errors.ts";
import { createRateLimiter, type RateLimiter } from "./http/rate-limit.ts";
import { applyBaseHeaders, refuseSocket, sendError } from "./http/respond.ts";
import { createRouter, type Route } from "./http/router.ts";
import { createUploadSlots, type UploadSlots } from "./http/upload-gate.ts";
import { createLog, type Log } from "./log.ts";
import { bodyRoutes } from "./routes/bodies.ts";
import { deleteRoutes } from "./routes/delete.ts";
import { groupRoutes } from "./routes/groups.ts";
import { headerRoutes } from "./routes/headers.ts";
import { healthRoutes } from "./routes/health.ts";
import { createPairingLimits, pairingRoutes, type PairingLimits } from "./routes/pairing.ts";
import { recoveryRoutes } from "./routes/recovery.ts";
import { snapshotRoutes } from "./routes/snapshots.ts";
import type { RelayContext } from "./services/context.ts";
import { purgeNonces } from "./services/nonce-service.ts";
import { createPairingMailboxes, type PairingMailboxes } from "./services/pairing-mailbox.ts";
import { openStore } from "./services/store.ts";

export interface RunningRelay {
  readonly url: string;
  readonly port: number;
  /** Open sockets, whatever their state: a way to see that refused clients are let go. */
  connections(): Promise<number>;
  close(): Promise<void>;
}

export interface RelayDeps {
  readonly now?: Now;
  readonly log?: (line: string) => void;
  /** Shorter in tests. */
  readonly timeouts?: Partial<Timeouts>;
}

export interface Timeouts {
  readonly headersMs: number;
  readonly requestMs: number;
  /** How often node:http looks for timed-out requests: the two above can be this much late. */
  readonly checkEveryMs: number;
  /** How long a refused upload is still read before the socket is dropped. */
  readonly lingerMs: number;
}

const TIMEOUTS: Timeouts = { headersMs: 10_000, requestMs: 60_000, checkEveryMs: 30_000, lingerMs: 2_000 };
const PURGE_EVERY_MS = 60_000;
const SWEEP_MAILBOXES_EVERY_MS = 30_000;
const CLOSE_GRACE_MS = 5_000;

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

function createHttpServer(handle: Handler, timeouts: Timeouts): { server: Server; inFlight: Set<Promise<void>> } {
  const inFlight = new Set<Promise<void>>();
  const server = createServer({ requireHostHeader: false, connectionsCheckingInterval: timeouts.checkEveryMs }, (req, res) => {
    applyBaseHeaders(res);
    const running = handle(req, res).catch(() => void res.destroy());
    inFlight.add(running);
    void running.finally(() => inFlight.delete(running));
  });
  server.headersTimeout = timeouts.headersMs;
  server.requestTimeout = timeouts.requestMs;
  server.on("checkExpectation", (_req, res: ServerResponse) => {
    applyBaseHeaders(res);
    sendError(res, new RelayError("invalid-request", "Unsupported Expect header"), timeouts.lingerMs, 417);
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

/** A periodic clean-up. A failure is logged and tried again next time. */
function every(ms: number, task: () => void, log: Log): NodeJS.Timeout {
  return setInterval(() => {
    try {
      task();
    } catch (error) {
      log("warn", "purge failed", { errName: error instanceof Error ? error.name : "unknown" });
    }
  }, ms).unref();
}

interface Memory {
  readonly limiter: RateLimiter; // signed requests
  readonly uploads: UploadSlots;
  readonly pairingLimits: PairingLimits;
  readonly mailboxes: PairingMailboxes;
}

function createMemory(config: RelayConfig, now: Now): Memory {
  return {
    limiter: createRateLimiter(config.requestsPerMinute, now),
    uploads: createUploadSlots(),
    pairingLimits: createPairingLimits(now),
    mailboxes: createPairingMailboxes(now),
  };
}

function buildRoutes(context: RelayContext, { mailboxes, pairingLimits }: Memory): Route[] {
  const signed = [groupRoutes, headerRoutes, deleteRoutes, bodyRoutes, snapshotRoutes, recoveryRoutes];
  return [...signed.flatMap((build) => build(context)), ...pairingRoutes(mailboxes, pairingLimits), ...healthRoutes()];
}

/** Returns what stops the timers. */
function startCleanUp(context: RelayContext, memory: Memory, log: Log): () => void {
  const { db, now } = context;
  const { limiter, pairingLimits, mailboxes } = memory;
  const timers = [
    every(PURGE_EVERY_MS, () => {
      purgeNonces(db, now());
      for (const each of [limiter, pairingLimits.creates, pairingLimits.slots]) each.prune();
    }, log),
    every(SWEEP_MAILBOXES_EVERY_MS, () => mailboxes.sweep(), log),
  ];
  return () => timers.forEach((timer) => clearInterval(timer));
}

export async function startRelay(config: RelayConfig, deps: RelayDeps = {}): Promise<RunningRelay> {
  const now = deps.now ?? systemNow;
  const log = createLog(config.logLevel, deps.log ?? ((line) => void process.stdout.write(`${line}\n`)), now);
  const context: RelayContext = { ...config, ...(await openStore(config.dataDir, now)), now };
  const { db } = context;
  const memory = createMemory(config, now);
  const timeouts = { ...TIMEOUTS, ...deps.timeouts };
  const routerDeps = { ...context, limiter: memory.limiter, uploads: memory.uploads, log, lingerMs: timeouts.lingerMs };
  const router = createRouter(buildRoutes(context, memory), routerDeps);
  const { server, inFlight } = createHttpServer(router, timeouts);
  let port: number;
  try {
    port = await listen(server, config.host, config.port);
  } catch (error) {
    db.close();
    throw error;
  }
  server.on("error", (error) => log("error", "server error", { errName: error.name }));
  const stopCleanUp = startCleanUp(context, memory, log);
  const host = config.host.includes(":") ? `[${config.host}]` : config.host;
  let closing: Promise<void> | undefined;
  return {
    url: `http://${host}:${port}`,
    port,
    connections: () => new Promise((resolve, reject) => server.getConnections((error, n) => (error ? reject(error) : resolve(n)))),
    close: () =>
      (closing ??= (async () => {
        stopCleanUp();
        await closeServer(server, inFlight);
        db.close();
      })()),
  };
}
