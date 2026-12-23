import { applyCodex, codexConfigPath, codexSnippet, detectCodex, planCodex, type CodexOptions } from "../agents/codex.ts";
import { forAgent } from "./agent-failure.ts";
import { StepFailure, type InitContext, type InitStep, type StepPlan } from "./contract.ts";

/* Codex: one table in config.toml. */

const optionsOf = ({ env, userHome, nodePath, factaEntry }: InitContext): CodexOptions => ({
  configFile: codexConfigPath(env, userHome),
  nodePath,
  entry: factaEntry,
});

const snippet = (options: CodexOptions): string => `Add to ${options.configFile}:\n${codexSnippet(options).trimEnd()}`;

/** Every touch of the user's Codex files goes through `forAgent`. */
const onConfig = <T>(options: CodexOptions, work: () => Promise<T>): Promise<T> =>
  forAgent(options.configFile, snippet(options), work);

async function plan(ctx: InitContext): Promise<StepPlan> {
  const options = optionsOf(ctx);
  if (!(await onConfig(options, () => detectCodex(ctx.env, ctx.userHome)))) {
    return { state: "skipped", detail: "Codex is not installed", manual: snippet(options) };
  }
  const next = await onConfig(options, () => planCodex(options));
  if (next.state === "manual") throw new StepFailure(next.reason, snippet(options));
  return next.state === "present"
    ? { state: "present", detail: "already registered" }
    : { state: "change", detail: `register the MCP server in ${options.configFile}` };
}

async function apply(ctx: InitContext): Promise<void> {
  const options = optionsOf(ctx);
  await onConfig(options, () => applyCodex(options));
}

export const codex: InitStep = { name: "codex", plan, apply };
