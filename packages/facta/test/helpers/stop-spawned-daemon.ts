import type { FactaPaths } from "../../src/home/paths.ts";
import { readToken } from "../../src/home/token.ts";
import { connectDaemon } from "../../src/ipc/client.ts";
import { isAlive, waitUntil } from "./process.ts";

const STARTS_WITHIN_MS = 20_000;
const EXITS_WITHIN_MS = 10_000;

/** The `afterEach` timeout a caller needs so the hook outlives the waits below. */
export const STOP_SPAWNED_DAEMON_TIMEOUT_MS = STARTS_WITHIN_MS + EXITS_WITHIN_MS + 5_000;

/**
 * Stops the daemon a test caused to be spawned under its own temp home, and waits until the process
 * is gone. The daemon may still be starting (the test failed or timed out first), so this keeps
 * connecting until it answers: giving up after one attempt left it running for good. Throws when it
 * cannot confirm the exit, so a leak is never silent. Returns the pid of the daemon it stopped.
 */
export async function stopSpawnedDaemon(paths: FactaPaths): Promise<number> {
  let pid = 0;
  const asked = await waitUntil(async () => {
    const token = (await readToken(paths)) ?? ""; // read each time: a starting daemon creates it
    const client = await connectDaemon({ socketPath: paths.socket, token }).catch(() => null);
    if (client === null) return false;
    try {
      pid = (await client.call("daemon.status", {})).pid;
      await client.call("daemon.shutdown", {});
      return true;
    } catch {
      return false;
    } finally {
      client.close();
    }
  }, STARTS_WITHIN_MS);
  if (!asked) throw new Error(`No daemon answered under ${paths.home}; one may still be running`);
  if (!(await waitUntil(() => !isAlive(pid), EXITS_WITHIN_MS))) throw new Error(`Daemon ${pid} did not exit after daemon.shutdown`);
  return pid;
}
