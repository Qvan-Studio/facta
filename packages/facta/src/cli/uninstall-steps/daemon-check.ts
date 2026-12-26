import { readDaemonInfo } from "../../home/daemon-info.ts";
import { isAlive } from "../daemon-control.ts";
import type { InitContext } from "../init-steps/contract.ts";

/* Whether a daemon of this home may still hold files open. */

/** True also for a daemon that refuses this version. */
export const answers = (ctx: InitContext): Promise<boolean> =>
  ctx.daemon.version().then(
    (version) => version !== null,
    () => true,
  );

/**
 * The pid in `daemon.json` while that process lives. A stopping daemon no longer answers but still
 * has the database open; the file is removed just before it lets go.
 */
export async function lingeringPid({ paths }: InitContext): Promise<number | null> {
  const pid = (await readDaemonInfo(paths))?.pid ?? null;
  return pid !== null && isAlive(pid) ? pid : null;
}
