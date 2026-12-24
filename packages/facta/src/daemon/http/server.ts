import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { HTTP_HEADERS_TIMEOUT_MS, HTTP_KEEP_ALIVE_MS, HTTP_REQUEST_TIMEOUT_MS } from "../limits.ts";
import type { Listener, ListenerEnv } from "../listener.ts";
import { checkHost, checkOrigin, type HttpFailure } from "./guards.ts";
import { applySecurityHeaders, sendFailure } from "./respond.ts";
import { createRouter, createTokenAuth } from "./router.ts";
import { buildRoutes } from "./routes/index.ts";

const LOOPBACK = "127.0.0.1"; // never "localhost" (can resolve to ::1) and never 0.0.0.0
const UNAVAILABLE: HttpFailure = { status: 503, code: "unavailable", message: "The daemon is shutting down" };
const OPTIONS_REFUSED: HttpFailure = { status: 405, code: "method_not_allowed", message: "Method not allowed" };

function busyPortError(port: number, cause: unknown): Error {
  return new Error(`Facta HTTP port ${port} is already in use; free it or change daemon.httpPort in config.json`, { cause });
}

/**
 * The daemon's HTTP listener: Host and Origin guards, then the router (token, protocol, body,
 * handler). `stop` refuses new requests, lets the running ones finish, then closes what is left.
 */
export function createHttpListener(env: ListenerEnv): Listener {
  const configuredPort = env.config.daemon.httpPort;
  let port = configuredPort;
  let stopping = false;
  let inFlight = 0;
  let drained: (() => void) | undefined;

  const routes = buildRoutes(env);
  const router = createRouter(routes, [createTokenAuth(env.token), env.runtime.viewer.auth], env.log, {
    protocolVersion: env.protocolVersion,
    onWrite: () => env.embedWorker.kick(),
  });

  function guard(req: IncomingMessage): HttpFailure | null {
    if (stopping) return UNAVAILABLE;
    return checkHost(req.headers, port) ?? checkOrigin(req.headers, port) ?? (req.method === "OPTIONS" ? OPTIONS_REFUSED : null);
  }

  function onRequest(req: IncomingMessage, res: ServerResponse): void {
    applySecurityHeaders(res);
    env.runtime.viewer.applyHeaders(req.url ?? "/", res);
    const refused = guard(req);
    if (refused !== null) {
      if (stopping) res.setHeader("connection", "close");
      sendFailure(res, refused);
      return;
    }
    inFlight += 1;
    res.once("close", () => {
      inFlight -= 1;
      if (inFlight === 0) drained?.();
    });
    router(req, res);
  }

  const server: Server = createServer({ requireHostHeader: false }, onRequest);
  server.requestTimeout = HTTP_REQUEST_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_MS;

  function listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) => {
        reject(error.code === "EADDRINUSE" ? busyPortError(configuredPort, error) : error);
      });
      server.listen({ host: LOOPBACK, port: configuredPort }, () => {
        server.on("error", (error) => env.log.error("http server error", { errName: error.name }));
        resolve((server.address() as AddressInfo).port);
      });
    });
  }

  function waitForInFlight(graceMs: number): Promise<void> {
    if (inFlight === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, graceMs);
      drained = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  return {
    async start() {
      port = await listen();
      return { httpPort: port };
    },
    async stop(graceMs) {
      stopping = true;
      if (!server.listening) return;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      await waitForInFlight(graceMs);
      server.closeAllConnections();
      await closed;
    },
  };
}
