import { npxForHome } from "../npx-for-home.ts";
import { serviceSpec } from "../service/spec.ts";
import { ServiceError, ServiceRefusedError, type ServiceBlocker, type ServiceManager } from "../service/types.ts";
import { StepFailure, type InitContext, type InitStep, type SkippedPlan, type StepPlan } from "./contract.ts";
import { DaemonStartError, installAndStart, runningVersion, stopDaemon } from "./service-control.ts";

/* The user service that runs the daemon from `current`. It comes after `current`, which it starts. */

const ON_DEMAND = "Nothing to do: the MCP server starts the daemon when an agent needs it.";
const stillUsed = (ctx: InitContext): string =>
  `It keeps starting the daemon. To remove Facta: ${npxForHome(ctx, "uninstall")}`;

const skipped = (detail: string): SkippedPlan => ({ state: "skipped", detail, manual: ON_DEMAND });
const NOT_SET_UP = "not set up by this run";
const RUN_AGAIN =
  "Run facta init --no-service again from a normal login session of this user: " +
  "it removes a definition that is not loaded, and leaves a loaded service in place.";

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

/** `--no-service`, or an upgrade of a home whose service cannot be used: nothing is installed. */
async function planWithout(ctx: InitContext): Promise<StepPlan> {
  const { noService, service } = ctx;
  const registration = noService ? ((await service?.registration()) ?? "none") : "none";
  if (service === null || registration === "none") return skipped(NOT_SET_UP);
  if (registration === "unreachable") {
    const detail = `${NOT_SET_UP}; the service manager cannot be reached from this session, so the installed definition stays`;
    return { state: "skipped", detail, manual: RUN_AGAIN };
  }
  if (registration === "loaded") {
    return { state: "skipped", detail: `${NOT_SET_UP}; the installed service stays and is still used`, manual: stillUsed(ctx) };
  }
  const detail = `remove the ${service.kind} definition at ${service.definitionPath()}, which is not loaded`;
  return { state: "change", detail, notes: [ON_DEMAND] };
}

async function plan(ctx: InitContext): Promise<StepPlan> {
  const { service } = ctx;
  if (!ctx.installService || service === null) return planWithout(ctx);
  const blocker = await service.blocker();
  if (blocker !== null) return skipped(blockedDetail(blocker));
  if (await isUp(ctx, service)) return { state: "present", detail: `${service.kind} runs the daemon` };
  return (await service.state()) === "not-installed"
    ? { state: "change", detail: `install the ${service.kind} service at ${service.definitionPath()} and start it` }
    : { state: "change", detail: `restart the ${service.kind} service` };
}

/** `stopDaemon`, with what it could not do returned: the start that follows shows whether it matters. */
async function stopFailure(ctx: InitContext): Promise<StepFailure | null> {
  try {
    await stopDaemon(ctx);
    return null;
  } catch (error) {
    if (!(error instanceof StepFailure)) throw error;
    return error;
  }
}

/** A daemon of this home still listens, whether it takes this version or refuses it. */
const listens = (ctx: InitContext): Promise<boolean> =>
  ctx.daemon.version().then(
    (version) => version !== null,
    () => true,
  );

/** For a daemon the service does not run: the service's can only take the lock once that one is gone. */
async function stopThenStart(ctx: InitContext, service: ServiceManager): Promise<void> {
  const unstopped = await stopFailure(ctx);
  try {
    await installAndStart(ctx, service);
  } catch (error) {
    // Without a service nothing replaces the old daemon, so that it did not stop still matters.
    if (error instanceof ServiceRefusedError && unstopped !== null) throw unstopped;
    // A refusing daemon that was the service's own is gone with the restart: nothing left to stop.
    if (unstopped === null || !(error instanceof DaemonStartError) || !(await listens(ctx))) throw error;
    throw new DaemonStartError(error.message, ctx.paths.daemonLog, unstopped.manual);
  }
}

/**
 * For the service's own daemon: the restart replaces it. A separate stop would let KeepAlive start
 * another, which the restart then kills.
 */
async function replaceOwn(ctx: InitContext, service: ServiceManager): Promise<void> {
  try {
    await installAndStart(ctx, service);
  } catch (error) {
    // Registered and restarted, yet a daemon of another version still answers: it was not the service's after all.
    const registered = await service.isCurrent(serviceSpec(ctx.platform, ctx.paths));
    const running = await runningVersion(ctx);
    if (!(error instanceof DaemonStartError) || !registered || running === null || running === ctx.version) throw error;
    await stopThenStart(ctx, service);
  }
}

/** For `--no-service`. A failure fails this step only: the agents must still be set up. */
async function removeDefinition(service: ServiceManager): Promise<void> {
  try {
    await service.uninstall();
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    const manual = `To finish, run: ${service.removeCommand()}\n  Then delete ${service.definitionPath()}.`;
    throw new StepFailure(`Could not remove the service: ${error.message}`, manual);
  }
}

async function apply(ctx: InitContext): Promise<void | SkippedPlan> {
  const { service } = ctx;
  if (service === null) return;
  if (!ctx.installService) return removeDefinition(service);
  try {
    if ((await service.state()) === "running") return await replaceOwn(ctx, service);
    await stopThenStart(ctx, service);
  } catch (error) {
    if (!(error instanceof ServiceRefusedError)) throw error;
    return skipped(`the service cannot be set up on this account: ${error.message}; the daemon will start on demand`);
  }
}

export const service: InitStep = { name: "service", plan, apply };
