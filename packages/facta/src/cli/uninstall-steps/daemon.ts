import { StepFailure, type InitContext, type InitStep, type StepPlan } from "../init-steps/contract.ts";
import { stopDaemon } from "../init-steps/service-control.ts";
import { stopByHand } from "../stop-by-hand.ts";
import { answers, lingeringPid } from "./daemon-check.ts";

/* The running daemon, which removing the service may have stopped already. It is never killed. */

const POLL_MS = 100;

/** A daemon that does not answer is known only by a pid in a file, which another program may have by now. */
function notStopped({ paths }: InitContext, pid: number | null, answering: boolean): StepFailure {
  const stale = answering ? "" : ` If no Facta daemon runs, delete ${paths.daemonInfo}.`;
  return new StepFailure("The Facta daemon has not stopped.", `${stopByHand(pid)}${stale}`);
}

async function plan(ctx: InitContext): Promise<StepPlan> {
  const running = (await answers(ctx)) || (await lingeringPid(ctx)) !== null;
  return running ? { state: "change", detail: "stop the running daemon" } : { state: "present", detail: "not running" };
}

async function apply(ctx: InitContext): Promise<void> {
  if (await answers(ctx)) await stopDaemon(ctx);
  // `stopDaemon` returns quietly from a daemon that is still stopping, so it is asked again. The
  // wait is the one for a daemon to come up.
  const deadline = Date.now() + ctx.startTimeoutMs;
  for (;;) {
    const pid = await lingeringPid(ctx);
    const answering = await answers(ctx);
    if (pid === null && !answering) return;
    if (Date.now() >= deadline) throw notStopped(ctx, pid, answering);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

export const daemon: InitStep = { name: "daemon", plan, apply };
