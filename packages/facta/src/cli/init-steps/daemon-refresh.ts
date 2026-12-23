import { lstat } from "node:fs/promises";
import { readDaemonInfo } from "../../home/daemon-info.ts";
import { DaemonRefusedError, StepFailure, type InitContext, type InitStep, type StepPlan } from "./contract.ts";

/*
 * Stops a running daemon of another version, so the next agent connection starts the new one (#27
 * replaces this with a service restart).
 */

const STOP_WAIT_MS = 10_000;
const STOP_POLL_MS = 100;

const stopByHand = (pid: number | null): string =>
  `Stop the running Facta daemon${pid === null ? "" : ` (pid ${pid})`}, then start a new agent session.`;

async function plan(ctx: InitContext): Promise<StepPlan> {
  let running: string | null;
  try {
    running = await ctx.daemon.version();
  } catch (error) {
    if (!(error instanceof DaemonRefusedError)) throw error;
    return { state: "skipped", detail: "the running daemon does not answer this version", manual: stopByHand(error.pid) };
  }
  if (running === null) return { state: "present", detail: "no daemon running" };
  return running === ctx.version
    ? { state: "present", detail: `the daemon runs ${running}` }
    : { state: "change", detail: `stop the running daemon (${running})` };
}

const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  );

async function apply({ daemon, paths, print }: InitContext): Promise<void> {
  // Read first: a daemon that does stop, late, removes the file.
  const pid = (await readDaemonInfo(paths))?.pid ?? null;
  try {
    await daemon.shutdown();
  } catch (error) {
    // `current` is already switched: the agents must still be registered.
    const reason = error instanceof Error ? error.message : String(error);
    throw new StepFailure(`Could not stop the running daemon: ${reason}`, stopByHand(pid));
  }
  // The daemon removes daemon.json last but one, just before it releases its lock.
  const deadline = Date.now() + STOP_WAIT_MS;
  while (await exists(paths.daemonInfo)) {
    if (Date.now() >= deadline) {
      print(`The old daemon is still stopping after ${STOP_WAIT_MS / 1000} seconds.`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS));
  }
}

export const daemonRefresh: InitStep = { name: "daemon-refresh", plan, apply };
