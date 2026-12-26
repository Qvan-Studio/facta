import { StepFailure, type InitContext, type InitStep, type StepPlan } from "../init-steps/contract.ts";
import type { ServiceManager } from "../service/types.ts";

/* The user service of this home. Another home's is left alone. */

const unreachable = (service: ServiceManager): StepFailure =>
  new StepFailure(
    "The service manager cannot be reached from this session, so the service may still be loaded.",
    `Run facta uninstall again from a normal login session of this user, or remove ${service.definitionPath()} by hand.`,
  );

async function plan({ service }: InitContext): Promise<StepPlan> {
  const nothing: StepPlan = { state: "present", detail: "nothing registered" };
  if (service === null) return nothing;
  const registration = await service.registration();
  if (registration === "unreachable") throw unreachable(service);
  if (registration !== "none") {
    return { state: "change", detail: `remove the ${service.kind} service at ${service.definitionPath()}` };
  }
  const blocker = await service.blocker();
  if (blocker?.kind !== "foreign") return nothing;
  const note = `The ${service.kind} service runs Facta from ${blocker.home ?? "another home"}, and is left as it is.`;
  return { ...nothing, notes: [note] };
}

async function apply({ service }: InitContext): Promise<void> {
  if (service === null) return;
  await service.uninstall();
  if ((await service.registration()) !== "none") {
    throw new StepFailure("The service is still registered.", `Remove ${service.definitionPath()} by hand.`);
  }
}

export const serviceStep: InitStep = { name: "service", plan, apply };
