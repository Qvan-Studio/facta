import { DaemonRefusedError, type InitContext, type InitStep, type StepPlan } from "./contract.ts";
import { stopByHand } from "../stop-by-hand.ts";
import { ownService, restartService, stopDaemon } from "./service-control.ts";

/*
 * Replaces a running daemon of another version: through the service when this home has one, else by
 * asking it to stop, so the next agent connection starts the new one. After the `service` step it has
 * nothing left to do.
 */

/** True when the `service` step is going to (re)start the daemon. */
async function serviceStepRestarts({ installService, service }: InitContext): Promise<boolean> {
  return installService && service !== null && (await service.blocker()) === null;
}

async function plan(ctx: InitContext): Promise<StepPlan> {
  let running: string | null;
  let refused: DaemonRefusedError | null = null;
  try {
    running = await ctx.daemon.version();
  } catch (error) {
    if (!(error instanceof DaemonRefusedError)) throw error;
    running = null;
    refused = error;
  }
  if (refused === null && running === null) return { state: "present", detail: "no daemon running" };
  if (running === ctx.version) return { state: "present", detail: `the daemon runs ${running}` };
  if (await serviceStepRestarts(ctx)) return { state: "present", detail: "the service step restarts it" };
  if ((await ownService(ctx)) !== null) return { state: "change", detail: "restart the service's daemon" };
  if (refused !== null) {
    return { state: "skipped", detail: "the running daemon does not answer this version", manual: stopByHand(refused.pid) };
  }
  return { state: "change", detail: `stop the running daemon (${running})` };
}

async function apply(ctx: InitContext): Promise<void> {
  const service = await ownService(ctx);
  if (service !== null) await restartService(ctx, service);
  else await stopDaemon(ctx);
}

export const daemonRefresh: InitStep = { name: "daemon-refresh", plan, apply };
