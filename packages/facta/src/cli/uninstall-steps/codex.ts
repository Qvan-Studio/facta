import { codexConfigPath, planCodexRemoval, removeCodex } from "../agents/codex.ts";
import { forAgent } from "../init-steps/agent-failure.ts";
import { StepFailure, type InitContext, type InitStep, type StepPlan } from "../init-steps/contract.ts";
import { ownsScript } from "./own.ts";

/* Codex: one table in config.toml. */

const byHand = (file: string): string => `Delete [mcp_servers.facta] from ${file}`;

async function plan(ctx: InitContext): Promise<StepPlan> {
  const file = codexConfigPath(ctx.env, ctx.userHome);
  const next = await forAgent(file, byHand(file), () => planCodexRemoval(file, ownsScript(ctx)));
  if (next.state === "manual") throw new StepFailure(next.reason, byHand(file));
  if (next.state === "change") return { state: "change", detail: `remove [mcp_servers.facta] from ${file}` };
  const notes =
    next.state === "foreign" ? [`[mcp_servers.facta] runs another Facta or something else, and is left as it is.`] : [];
  return { state: "present", detail: `nothing registered in ${file}`, notes };
}

async function apply(ctx: InitContext): Promise<void> {
  const file = codexConfigPath(ctx.env, ctx.userHome);
  await forAgent(file, byHand(file), () => removeCodex(file, ownsScript(ctx)));
}

export const codex: InitStep = { name: "codex", plan, apply };
