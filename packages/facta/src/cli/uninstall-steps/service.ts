import { StepFailure, type InitContext, type InitStep, type StepPlan } from "../init-steps/contract.ts";
import { npxForHome } from "../npx-for-home.ts";
import { ServiceError, type ServiceManager } from "../service/types.ts";

/* The user service of this home. Another home's is left alone. */

/** A Windows task stays registered without its file, so there the task itself has to go. */
const removal = ({ platform }: InitContext, service: ServiceManager): string =>
  platform === "win32" ? "delete Facta's task in Task Scheduler" : `remove ${service.definitionPath()}`;

/** Not by its file on Windows: the task can be there without one. */
export const serviceName = (service: ServiceManager): string =>
  service.kind === "schtasks" ? "Facta's task in Task Scheduler" : `the ${service.kind} service at ${service.definitionPath()}`;

const unreachable = (ctx: InitContext, service: ServiceManager): StepFailure =>
  new StepFailure(
    "The service manager cannot be reached from this session, so the service may still be loaded.",
    `From a normal login session of this user (or ${removal(ctx, service)} by hand first), run: ${npxForHome(ctx, "uninstall")}`,
  );

/** A blocker without a home may be this one's: a service whose definition file is gone says nothing. */
function leftNote(service: ServiceManager, home: string | null): string {
  if (home !== null) return `The ${service.kind} service runs Facta from ${home}, and is left as it is.`;
  return (
    `A ${service.kind} service of Facta's name is registered, but it cannot be told which home it runs. ` +
    `It is left as it is. If it is this home's, remove it: ${service.removeCommand()}`
  );
}

async function plan(ctx: InitContext): Promise<StepPlan> {
  const { service } = ctx;
  const nothing: StepPlan = { state: "present", detail: "nothing registered" };
  if (service === null) return nothing;
  const registration = await service.registration();
  if (registration === "unreachable") throw unreachable(ctx, service);
  if (registration !== "none") {
    return { state: "change", detail: `remove ${serviceName(service)}` };
  }
  const blocker = await service.blocker();
  if (blocker?.kind !== "foreign") return nothing;
  return { ...nothing, notes: [leftNote(service, blocker.home)] };
}

async function apply(ctx: InitContext): Promise<void> {
  const { service } = ctx;
  if (service === null) return;
  // Deleting only the file would leave a service running.
  const byHand = `To finish, run: ${service.removeCommand()}\n  Then run: ${npxForHome(ctx, "uninstall")}`;
  try {
    await service.uninstall();
  } catch (error) {
    // Any other error would end the whole run, see `step-runner.ts`.
    if (!(error instanceof ServiceError)) throw error;
    throw new StepFailure(`Could not remove the service: ${error.message}`, byHand);
  }
  if ((await service.registration()) !== "none") throw new StepFailure("The service is still registered.", byHand);
}

export const serviceStep: InitStep = { name: "service", plan, apply };
