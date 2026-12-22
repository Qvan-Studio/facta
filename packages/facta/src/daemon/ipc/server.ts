import { createServer, type Server, type Socket } from "node:net";
import type { FactaPaths } from "../../home/paths.ts";
import { ensurePrivateDir } from "../../home/secure-fs.ts";
import type { Listener } from "../listener.ts";
import { MAX_CONNECTIONS } from "../limits.ts";
import type { Logger } from "../log.ts";
import { handleConnection, type Connection } from "./connection.ts";
import type { MethodHandlers } from "./handlers.ts";
import { listenOnSocket, removeSocketFile } from "./socket-listen.ts";

export interface IpcServerOptions {
  paths: FactaPaths;
  token: string;
  handlers: MethodHandlers;
  log: Logger;
  daemonVersion: string;
  protocolVersion: string;
}

const CLOSE_FLUSH_MS = 1_000;

/** Stop accepting, wait up to `graceMs` for accepted requests, then close every connection. */
async function drainAndClose(server: Server, connections: ReadonlySet<Connection>, graceMs: number): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  let timer: NodeJS.Timeout | undefined;
  const grace = new Promise<void>((resolve) => (timer = setTimeout(resolve, graceMs)));
  await Promise.race([Promise.all([...connections].map((c) => c.idle())), grace]);
  clearTimeout(timer);
  for (const connection of connections) connection.close();
  const flush = setTimeout(() => connections.forEach((c) => c.destroy()), CLOSE_FLUSH_MS);
  await closed;
  clearTimeout(flush);
}

/** The Unix socket / named pipe listener. `stop` refuses new requests, waits for running ones, then closes. */
export function createIpcServer(opts: IpcServerOptions): Listener {
  const { paths, log } = opts;
  const connections = new Set<Connection>();
  let shuttingDown = false;
  let server: Server | undefined;

  function onSocket(socket: Socket): void {
    if (shuttingDown || connections.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    const connection = handleConnection(socket, {
      token: opts.token,
      daemonVersion: opts.daemonVersion,
      protocolVersion: opts.protocolVersion,
      handlers: opts.handlers,
      log,
      isShuttingDown: () => shuttingDown,
    });
    connections.add(connection);
    socket.on("close", () => connections.delete(connection));
  }

  return {
    async start() {
      // Idempotent: main already did this, but the guarantee belongs next to the socket.
      await ensurePrivateDir(paths.home);
      const created = createServer(onSocket);
      await listenOnSocket(created, paths.socket);
      created.on("error", (error: NodeJS.ErrnoException) => log.error("socket server error", { errCode: error.code }));
      server = created;
      return {};
    },
    async stop(graceMs) {
      shuttingDown = true;
      if (server === undefined) return;
      await drainAndClose(server, connections, graceMs);
      await removeSocketFile(paths.socket);
    },
  };
}
