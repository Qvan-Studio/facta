import { extractionEnabled, loadConfig } from "../../home/config.ts";
import {
  applyHooks,
  claudeCodeHookSupport,
  claudeMcpCommand,
  ClaudeCliError,
  claudePaths,
  claudeVersion,
  detectClaudeCode,
  matchesClaudeMcp,
  MIN_CLAUDE_CODE_VERSION,
  planHooks,
  readClaudeMcp,
  readClaudeVersion,
  registerClaudeMcp,
  type ClaudeCodeInstall,
  type HooksOptions,
} from "../agents/claude-code.ts";
import { AgentFileError } from "../agents/json-file.ts";
import { StepFailure, type InitContext, type InitStep, type StepPlan } from "./contract.ts";

/* Claude Code: the MCP server through its CLI, the hooks in settings.json. */

const mcpCommand = ({ nodePath, factaEntry, platform }: InitContext): string =>
  claudeMcpCommand({ nodePath, entry: factaEntry, platform });

interface State {
  readonly install: Exclude<ClaudeCodeInstall, { state: "absent" }>;
  readonly needsMcp: boolean;
  /** Null when the installed Claude Code is too old for the hooks. */
  readonly hooks: HooksOptions | null;
  readonly needsHooks: boolean;
  readonly notes: readonly string[];
}

/** Whether to write hooks, and what to tell the user about the version. */
async function hookSupport(ctx: InitContext, install: State["install"]): Promise<{ write: boolean; notes: string[] }> {
  const output = install.state === "cli" ? await readClaudeVersion(ctx.exec, install.program) : null;
  const support = claudeCodeHookSupport(output);
  if (support === "too_old") {
    const note =
      `Claude Code ${claudeVersion(output)} is too old for Facta's hooks (needs ${MIN_CLAUDE_CODE_VERSION} or newer). ` +
      'Run "claude update", then run init again. The memory tools work without them.';
    return { write: false, notes: [note] };
  }
  if (support === "supported") return { write: true, notes: [] };
  return { write: true, notes: [`Could not read the Claude Code version. Facta's hooks need ${MIN_CLAUDE_CODE_VERSION} or newer.`] };
}

/** Null when Claude Code is not installed. */
async function inspect(ctx: InitContext): Promise<State | null> {
  const install = await detectClaudeCode(ctx.env, ctx.userHome, ctx.platform);
  if (install.state === "absent") return null;
  const { settingsFile, stateFile } = claudePaths(ctx.env, ctx.userHome);
  const server = { nodePath: ctx.nodePath, entry: ctx.factaEntry };
  const needsMcp = !matchesClaudeMcp(await readClaudeMcp(stateFile), server);
  const { write, notes } = await hookSupport(ctx, install);
  if (!write) return { install, needsMcp, hooks: null, needsHooks: false, notes };
  const includeStop = extractionEnabled(await loadConfig(ctx.paths));
  const hooks = { ...server, settingsFile, includeStop };
  return { install, needsMcp, hooks, needsHooks: (await planHooks(hooks)) === "change", notes };
}

const byHand = (ctx: InitContext): string =>
  `Fix the problem and run init again, or register the MCP server by hand: ${mcpCommand(ctx)}`;

const asFailure = (ctx: InitContext, error: unknown): unknown =>
  error instanceof AgentFileError || error instanceof ClaudeCliError ? new StepFailure(error.message, byHand(ctx)) : error;

function describe(state: State): string {
  const parts = [
    state.needsMcp && state.install.state === "cli" ? "register the MCP server" : "",
    state.needsHooks ? `add hooks to ${state.hooks?.settingsFile}` : "",
  ];
  return parts.filter((part) => part !== "").join(" and ");
}

async function plan(ctx: InitContext): Promise<StepPlan> {
  let state: State | null;
  try {
    state = await inspect(ctx);
  } catch (error) {
    throw asFailure(ctx, error);
  }
  if (state === null) {
    const manual = `After installing Claude Code, run init again, or: ${mcpCommand(ctx)}`;
    return { state: "skipped", detail: "Claude Code is not installed", manual };
  }
  const noCli = state.needsMcp && state.install.state !== "cli";
  const manual = `The claude command is not on PATH. Register the MCP server by hand: ${mcpCommand(ctx)}`;
  const notes = noCli ? [...state.notes, manual] : state.notes;
  const detail = describe(state);
  if (detail !== "") return { state: "change", detail, notes };
  if (noCli) return { state: "skipped", detail: "the MCP server is not registered", manual, notes: state.notes };
  return { state: "present", detail: "already registered", notes };
}

/** The hooks are written even when the CLI fails: they do not depend on it. */
async function apply(ctx: InitContext): Promise<void> {
  const state = await inspect(ctx).catch((error: unknown) => Promise.reject(asFailure(ctx, error)));
  if (state === null) return;
  const failures: unknown[] = [];
  const attempt = async (work: () => Promise<unknown>): Promise<void> => {
    await work().catch((error: unknown) => failures.push(error));
  };
  const { install, hooks } = state;
  if (state.needsMcp && install.state === "cli") {
    const { stateFile } = claudePaths(ctx.env, ctx.userHome);
    const server = { exec: ctx.exec, claude: install.program, stateFile, nodePath: ctx.nodePath, entry: ctx.factaEntry };
    await attempt(() => registerClaudeMcp(server));
  }
  if (state.needsHooks && hooks !== null) await attempt(() => applyHooks(hooks));
  if (failures.length > 0) throw asFailure(ctx, failures[0]);
}

export const claudeCode: InitStep = { name: "claude-code", plan, apply };
