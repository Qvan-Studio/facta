import type { JoinerDeps } from "../app/join.ts";
import { endJoinPause, loadConfig, pauseSyncForJoin } from "../home/config.ts";
import type { FactaPaths } from "../home/paths.ts";
import { DaemonCallError } from "../ipc/client.ts";
import { openDaemon } from "./daemon-probe.ts";

/* config.json's side of a join, and the running daemon told to read it: `cli/wire.ts` wires it. */

/**
 * The daemon reads the pause and answers. A registration goes through its one loop, so the answer
 * comes after any cycle already running, and is a refusal.
 */
async function awaitDaemonHold(paths: FactaPaths): Promise<void> {
  const client = await openDaemon(paths);
  if (client === null) return; // one that starts later reads the pause first
  try {
    await client.call("sync.register", {});
  } catch (error) {
    if (!(error instanceof DaemonCallError)) throw error;
  } finally {
    client.close();
  }
}

/** A paused daemon has no timer of its own, so it is asked to look again. Best effort. */
async function nudgeDaemon(paths: FactaPaths): Promise<void> {
  const client = await openDaemon(paths);
  if (client === null) return;
  try {
    await client.call("sync.status", {});
  } finally {
    client.close();
  }
}

export function joinRelaySettings(paths: FactaPaths): JoinerDeps["relay"] {
  let undo: (() => Promise<void>) | undefined;
  const save = async (url: string, deviceAddOpId?: string): Promise<void> => {
    await loadConfig(paths); // an invalid file is refused, not rewritten
    const back = await pauseSyncForJoin(paths, url, deviceAddOpId);
    undo ??= back; // the first write's undo is the state from before the join
  };
  return {
    async hold(url) {
      await save(url);
      await awaitDaemonHold(paths);
    },
    save,
    resume: () => endJoinPause(paths),
    async restore() {
      if (undo === undefined) return;
      await undo();
      await nudgeDaemon(paths).catch(() => undefined);
    },
  };
}
