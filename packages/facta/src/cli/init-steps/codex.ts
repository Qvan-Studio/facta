import { applyCodex, codexConfigPath, codexSnippet, detectCodex, planCodex, type CodexOptions } from "../agents/codex.ts";
import { AgentFileError } from "../agents/json-file.ts";
import { StepFailure, type InitContext, type InitStep, type StepPlan } from "./contract.ts";

/* Codex: one table in config.toml. */

const optionsOf = ({ env, userHome, nodePath, factaEntry }: InitContext): CodexOptions => ({
  configFile: codexConfigPath(env, userHome),
  nodePath,
  entry: factaEntry,
});

const snippet = (options: CodexOptions): string => `Add to ${options.configFile}:\n${codexSnippet(options).trimEnd()}`;

const asFailure = (options: CodexOptions, error: unknown): unknown =>
  error instanceof AgentFileError ? new StepFailure(error.message, snippet(options)) : error;

async function plan(ctx: InitContext): Promise<StepPlan> {
  const options = optionsOf(ctx);
  if (!(await detectCodex(ctx.env, ctx.userHome))) {
    return { state: "skipped", detail: "Codex is not installed", manual: snippet(options) };
  }
  const next = await planCodex(options).catch((error: unknown) => Promise.reject(asFailure(options, error)));
  if (next.state === "manual") throw new StepFailure(next.reason, snippet(options));
  return next.state === "present"
    ? { state: "present", detail: "already registered" }
    : { state: "change", detail: `register the MCP server in ${options.configFile}` };
}

async function apply(ctx: InitContext): Promise<void> {
  const options = optionsOf(ctx);
  await applyCodex(options).catch((error: unknown) => Promise.reject(asFailure(options, error)));
}

export const codex: InitStep = { name: "codex", plan, apply };
