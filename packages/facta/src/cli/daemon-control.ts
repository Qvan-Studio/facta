import { readDaemonInfo } from "../home/daemon-info.ts";
import type { FactaPaths } from "../home/paths.ts";
import { DaemonHandshakeTimeoutError } from "../ipc/client.ts";
import { openDaemon, within } from "./daemon-probe.ts";
import type { ServiceDeps } from "./service/types.ts";
import { stopByHand } from "./stop-by-hand.ts";

/* What a service manager asks of this home's daemon over IPC. */

const POLL_MS = 100;

export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

async function answers(paths: FactaPaths): Promise<boolean> {
  try {
    const client = await openDaemon(paths);
    client?.close();
    return client !== null;
  } catch {
    return false;
  }
}

/** It never kills: a daemon that stays is reported. */
async function shutdownAndWait(paths: FactaPaths, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const client = await openDaemon(paths, timeoutMs).catch(async (error: unknown) => {
    if (error instanceof DaemonHandshakeTimeoutError) throw error;
    // Not the refusing daemon's own message, which says to run `facta upgrade`.
    const refusing = (await readDaemonInfo(paths))?.pid ?? null;
    throw new Error(`The running Facta daemon does not answer this version. ${stopByHand(refusing)}`);
  });
  if (client === null) return;
  // Read first: the daemon removes the file on its way out.
  const pid = (await readDaemonInfo(paths))?.pid ?? null;
  try {
    await within(client.call("daemon.shutdown", {}), timeoutMs);
  } finally {
    client.close();
  }
  while (pid !== null && isAlive(pid)) {
    if (Date.now() >= deadline) throw new Error(`The Facta daemon (pid ${pid}) did not exit within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

export const serviceDaemon = (paths: FactaPaths): ServiceDeps["daemon"] => ({
  answers: () => answers(paths),
  shutdownAndWait: (timeoutMs) => shutdownAndWait(paths, timeoutMs),
});
