import { chmod, lstat, unlink } from "node:fs/promises";
import type { Server } from "node:net";

/*
 * Binding the daemon socket (docs: issue #20, "Directory and socket permissions"). On Unix the
 * home directory (0700) is the real guarantee; the umask makes the socket 0600 from birth; the
 * explicit chmod plus lstat verifies the result. On Windows there are no POSIX modes: the pipe has
 * the default ACL and access is gated by the token proof in the handshake.
 */

const SOCKET_MODE = 0o600;
const BIND_UMASK = 0o177; // 0777 & ~0177 = 0600

/** Tests only: replaces the path chmod, to prove the umask alone already makes the socket 0600. */
export interface ListenOptions {
  chmodSocket?: (path: string, mode: number) => Promise<void>;
}

/** We hold the daemon lock, so a socket file at the path is stale. Anything else is not ours to delete. */
async function removeStaleSocket(socketPath: string): Promise<void> {
  let info;
  try {
    info = await lstat(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!info.isSocket()) throw new Error(`${socketPath} exists and is not a socket; refusing to delete it`);
  await unlink(socketPath);
}

/** `listen` with the umask narrowed; it is restored in both the `listening` and `error` paths. */
function bindPrivate(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const previous = process.umask(BIND_UMASK);
    let restored = false;
    const restore = (): void => {
      if (restored) return;
      restored = true;
      process.umask(previous);
    };
    const onError = (error: Error): void => {
      restore();
      server.removeListener("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      restore();
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    try {
      server.listen(socketPath);
    } catch (error) {
      onError(error as Error);
    }
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function verifySocket(socketPath: string): Promise<string | null> {
  const info = await lstat(socketPath);
  if (!info.isSocket()) return `${socketPath} is not a socket`;
  const mode = info.mode & 0o777;
  if (mode !== SOCKET_MODE) return `${socketPath} has mode ${mode.toString(8)}, expected 600`;
  if (process.getuid !== undefined && info.uid !== process.getuid()) return `${socketPath} is owned by another user`;
  return null;
}

export async function listenUnix(server: Server, socketPath: string, opts: ListenOptions = {}): Promise<void> {
  await removeStaleSocket(socketPath);
  await bindPrivate(server, socketPath);
  try {
    await (opts.chmodSocket ?? chmod)(socketPath, SOCKET_MODE);
    const problem = await verifySocket(socketPath);
    if (problem !== null) throw new Error(`${problem}; refusing to serve`);
  } catch (error) {
    await closeServer(server);
    throw error;
  }
}

export function listenPipe(server: Server, pipeName: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      reject(
        error.code === "EADDRINUSE"
          ? new Error(`The pipe name ${pipeName} is in use by another process`)
          : error,
      );
    });
    server.listen(pipeName, () => resolve());
  });
}

export function listenOnSocket(server: Server, socketPath: string): Promise<void> {
  return process.platform === "win32" ? listenPipe(server, socketPath) : listenUnix(server, socketPath);
}

/** Removes the socket file after a stop; the server unlinks it on a clean close, this covers the rest. */
export async function removeSocketFile(socketPath: string): Promise<void> {
  if (process.platform === "win32") return;
  await removeStaleSocket(socketPath).catch(() => undefined);
}
