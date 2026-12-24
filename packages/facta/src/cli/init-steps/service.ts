import { serviceSpec } from "../service/spec.ts";
import type { ServiceBlocker, ServiceManager } from "../service/types.ts";
import type { InitContext, InitStep, StepPlan } from "./contract.ts";
import { installAndStart, runningVersion, stopDaemon } from "./service-control.ts";

/* The user service that runs the daemon from `current`. It comes after `current`, which it starts. */

const ON_DEMAND = "Nothing to do: the MCP server starts the daemon when an agent needs it.";

const skipped = (detail: string): StepPlan => ({ state: "skipped", detail, manual: ON_DEMAND });

function blockedDetail(blocker: ServiceBlocker): string {
  if (blocker.kind === "unavailable") return "no user service manager; the daemon will start on demand";
  return `the service already runs Facta from ${blocker.home ?? "another home"}; this home starts its daemon on demand`;
}

async function isUp(ctx: InitContext, service: ServiceManager): Promise<boolean> {
  return (
    (await service.isCurrent(serviceSpec(ctx.platform, ctx.paths))) &&
    (await service.state()) === "running" &&
    (await runningVersion(ctx)) === ctx.version
  );
}

async function plan(ctx: InitContext): Promise<StepPlan> {
  const { service } = ctx;
  if (!ctx.installService || service === null) return skipped("not installed; the daemon starts on demand");
  const blocker = await service.blocker();
  if (blocker !== null) return skipped(blockedDetail(blocker));
  if (await isUp(ctx, service)) return { state: "present", detail: `${service.kind} runs the daemon` };
  return (await service.state()) === "not-installed"
    ? { state: "change", detail: `install the ${service.kind} service at ${service.definitionPath()} and start it` }
    : { state: "change", detail: `restart the ${service.kind} service` };
}

async function apply(ctx: InitContext): Promise<void> {
  if (ctx.service === null) return;
  // Whoever started it: the service's daemon can only take the lock once this one is gone. A daemon
  // that will not stop fails the wait below, or is the service's own, which the restart ends.
  await stopDaemon(ctx).catch(() => undefined);
  await installAndStart(ctx, ctx.service);
}

export const service: InitStep = { name: "service", plan, apply };
