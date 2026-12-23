import { createServer, type Server, type Socket } from "node:net";
import type { FactaPaths } from "../../home/paths.ts";
import { ensurePrivateDir } from "../../home/secure-fs.ts";
import type { Listener } from "../listener.ts";
import { MAX_CONNECTIONS, MAX_REFUSED_CONNECTIONS } from "../limits.ts";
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
async function drainAndClose(server: Server, sets: ReadonlyArray<ReadonlySet<Connection>>, graceMs: number): Promise<void> {
  const open = (): Connection[] => sets.flatMap((set) => [...set]);
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  let timer: NodeJS.Timeout | undefined;
  const grace = new Promise<void>((resolve) => (timer = setTimeout(resolve, graceMs)));
  await Promise.race([Promise.all(open().map((c) => c.idle())), grace]);
  clearTimeout(timer);
  for (const connection of open()) connection.close();
  const flush = setTimeout(() => open().forEach((c) => c.destroy()), CLOSE_FLUSH_MS);
  await closed;
  clearTimeout(flush);
}

/** The Unix socket / named pipe listener. `stop` refuses new requests, waits for running ones, then closes. */
export function createIpcServer(opts: IpcServerOptions): Listener {
  const { paths, log } = opts;
  const connections = new Set<Connection>();
  /** Over the limit, kept only until their `hello` is answered. They do not count as `connections`. */
  const refused = new Set<Connection>();
  let shuttingDown = false;
  let server: Server | undefined;

  function onSocket(socket: Socket): void {
    const isFull = connections.size >= MAX_CONNECTIONS;
    if (shuttingDown || (isFull && refused.size >= MAX_REFUSED_CONNECTIONS)) {
      socket.destroy();
      return;
    }
    if (isFull) log.warn("connection limit reached", { connections: connections.size });
    const connection = handleConnection(socket, {
      token: opts.token,
      daemonVersion: opts.daemonVersion,
      protocolVersion: opts.protocolVersion,
      handlers: opts.handlers,
      log,
      isFull,
      isShuttingDown: () => shuttingDown,
    });
    const owner = isFull ? refused : connections;
    owner.add(connection);
    socket.on("close", () => owner.delete(connection));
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
      await drainAndClose(server, [connections, refused], graceMs);
      await removeSocketFile(paths.socket);
    },
  };
}
