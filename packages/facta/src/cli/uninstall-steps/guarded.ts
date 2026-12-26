import { StepFailure, type InitContext, type InitStep } from "../init-steps/contract.ts";

/*
 * An uninstall step never stops the others: whatever goes wrong in it is reported with what to do
 * by hand (`applySteps` throws anything that is not a `StepFailure`).
 */

export function guarded(step: InitStep, manual: (ctx: InitContext) => string): InitStep {
  const wrap = async <T>(ctx: InitContext, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof StepFailure) throw error;
      throw new StepFailure(error instanceof Error ? error.message : String(error), manual(ctx));
    }
  };
  return {
    name: step.name,
    plan: (ctx) => wrap(ctx, () => step.plan(ctx)),
    apply: (ctx) => wrap(ctx, () => step.apply(ctx)),
  };
}
