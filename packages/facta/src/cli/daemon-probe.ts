import type { FactaPaths } from "../home/paths.ts";
import { readToken } from "../home/token.ts";
import { connectDaemon, type DaemonClient } from "../ipc/client.ts";
import { FACTA_VERSION } from "../ipc/version.ts";
import { isUnreachable } from "../mcp/autostart.ts";

/* Asking a daemon that may not be there, for `init` and `status`. Nothing here starts one. */

export const DAEMON_PROBE_MS = 1_000;

export class DaemonTimeoutError extends Error {
  constructor(ms: number) {
    super(`The Facta daemon did not answer within ${ms} ms`);
    this.name = "DaemonTimeoutError";
  }
}

/** `work`, or a `DaemonTimeoutError` after `ms`. */
export async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DaemonTimeoutError(ms)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Null when no daemon is listening. Throws when one is but the handshake fails. */
export async function openDaemon(paths: FactaPaths, timeoutMs = DAEMON_PROBE_MS): Promise<DaemonClient | null> {
  const token = await readToken(paths);
  if (token === null) return null;
  try {
    return await connectDaemon({
      socketPath: paths.socket,
      token,
      client: { name: "facta-cli", version: FACTA_VERSION },
      handshakeTimeoutMs: timeoutMs,
    });
  } catch (error) {
    if (isUnreachable(error)) return null;
    throw error;
  }
}
