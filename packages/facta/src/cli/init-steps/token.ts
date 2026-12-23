import { ensureToken, readToken } from "../../home/token.ts";
import type { InitContext, InitStep, StepPlan } from "./contract.ts";

/* The token that guards the daemon's socket. Never printed. */

async function plan({ paths }: InitContext): Promise<StepPlan> {
  return (await readToken(paths)) === null
    ? { state: "change", detail: `create ${paths.token}` }
    : { state: "present", detail: "already present" };
}

async function apply({ paths }: InitContext): Promise<void> {
  await ensureToken(paths);
}

export const token: InitStep = { name: "token", plan, apply };
