import { readCurrent } from "./install/current-link.ts";
import { installLayout } from "./install/layout.ts";
import { StepFailure, type InitContext, type InitStep, type StepPlan } from "./init-steps/index.ts";
import { rollBack } from "./init-steps/rollback.ts";
import { DaemonStartError } from "./init-steps/service-control.ts";

/* Planning, printing and applying steps, for `facta init` and `facta upgrade`. */

/** A step with its plan, or with why its agent cannot be set up. */
export type Planned = { readonly step: InitStep } & ({ readonly plan: StepPlan } | { readonly failure: StepFailure });

const NAME_WIDTH = 16; // one more than the longest name, "recovery-phrase"
const MARKS = { present: "✓", change: "→", skipped: "-", failed: "✗" } as const;

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const line = (mark: keyof typeof MARKS, name: string, detail: string): string =>
  `${MARKS[mark]} ${name.padEnd(NAME_WIDTH)}${detail}`;

export async function planSteps(steps: readonly InitStep[], ctx: InitContext): Promise<Planned[]> {
  const planned: Planned[] = [];
  for (const step of steps) {
    try {
      planned.push({ step, plan: await step.plan(ctx) });
    } catch (error) {
      if (!(error instanceof StepFailure)) throw error;
      planned.push({ step, failure: error });
    }
  }
  return planned;
}

type Out = (line: string) => void;

function reportFailure(name: string, failure: StepFailure, out: Out): StepFailure {
  out(line("failed", name, failure.message));
  out(`  ${failure.manual}`);
  return failure;
}

/** Applies one step and prints its line. Returns what failed, when the other steps may still run. */
async function runStep(item: Planned, ctx: InitContext, out: Out): Promise<StepFailure | null> {
  const { name } = item.step;
  if ("failure" in item) return reportFailure(name, item.failure, out);
  let { plan } = item;
  if (plan.state === "change") {
    try {
      plan = (await item.step.apply(ctx)) ?? plan;
    } catch (error) {
      if (!(error instanceof StepFailure)) throw new Error(`${name}: ${messageOf(error)}`, { cause: error });
      return reportFailure(name, error, out);
    }
  }
  out(line(plan.state, name, plan.detail));
  for (const note of plan.notes ?? []) out(`  ${note}`);
  if (plan.state === "skipped" && !plan.notes?.includes(plan.manual)) out(`  ${plan.manual}`);
  return null;
}

/**
 * Applies the planned steps and returns the exit code. When another version was in use and the new
 * daemon does not come up, goes back to it.
 */
export async function applySteps(planned: readonly Planned[], ctx: InitContext, out: Out): Promise<0 | 1> {
  const previous = await readCurrent(installLayout(ctx.paths.home));
  const failures: StepFailure[] = [];
  for (const item of planned) {
    const failure = await runStep(item, ctx, out);
    if (failure !== null) failures.push(failure);
  }
  const notStarted = failures.some((failure) => failure instanceof DaemonStartError);
  if (notStarted && previous !== null && previous !== ctx.version) await rollBack(ctx, previous);
  return failures.length === 0 ? 0 : 1;
}
