import { extractionEnabled, loadConfig } from "../../home/config.ts";
import { renderClaudeCodeHooks } from "../../hook/settings-template.ts";
import {
  applyHooks,
  claudeCodeHookSupport,
  claudeMcpCommand,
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
import { combined, forAgent } from "./agent-failure.ts";
import { StepFailure, type InitContext, type InitStep, type StepPlan } from "./contract.ts";

/* Claude Code: the MCP server through its CLI, the hooks in settings.json. */

const mcpCommand = ({ nodePath, factaEntry, platform }: InitContext): string =>
  claudeMcpCommand({ nodePath, entry: factaEntry, platform });

const mcpByHand = (ctx: InitContext): string => `To register the MCP server by hand: ${mcpCommand(ctx)}`;

function hooksByHand({ nodePath, factaEntry }: InitContext, { settingsFile, includeStop }: HooksOptions): string {
  const hooks = renderClaudeCodeHooks({ program: nodePath, prefixArgs: [factaEntry], includeStop });
  return `Add these hooks to ${settingsFile}:\n${JSON.stringify(hooks, null, 2)}`;
}

interface State {
  readonly install: Exclude<ClaudeCodeInstall, { state: "absent" }>;
  readonly needsMcp: boolean;
  /** Null when the installed Claude Code is too old for the hooks. */
  readonly hooks: HooksOptions | null;
  readonly needsHooks: boolean;
  /** Why settings.json cannot be used. It does not hold back the MCP server. */
  readonly hooksFailure: StepFailure | null;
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

type HooksState = Pick<State, "hooks" | "needsHooks" | "hooksFailure">;

/** Facta's own config.json is read outside `forAgent`: an invalid one stops init. */
async function hooksState(ctx: InitContext, settingsFile: string): Promise<HooksState> {
  const includeStop = extractionEnabled(await loadConfig(ctx.paths));
  const hooks = { nodePath: ctx.nodePath, entry: ctx.factaEntry, settingsFile, includeStop };
  try {
    const planned = await forAgent(settingsFile, hooksByHand(ctx, hooks), () => planHooks(hooks));
    return { hooks, needsHooks: planned === "change", hooksFailure: null };
  } catch (error) {
    if (!(error instanceof StepFailure)) throw error;
    return { hooks, needsHooks: false, hooksFailure: error };
  }
}

/** Null when Claude Code is not installed. */
async function inspect(ctx: InitContext): Promise<State | null> {
  const { configDir, settingsFile, stateFile } = claudePaths(ctx.env, ctx.userHome);
  const install = await forAgent(configDir, mcpByHand(ctx), () => detectClaudeCode(ctx.env, ctx.userHome, ctx.platform));
  if (install.state === "absent") return null;
  const server = { nodePath: ctx.nodePath, entry: ctx.factaEntry };
  const registered = await forAgent(stateFile, mcpByHand(ctx), () => readClaudeMcp(stateFile));
  const needsMcp = !matchesClaudeMcp(registered, server);
  const { write, notes } = await forAgent(configDir, mcpByHand(ctx), () => hookSupport(ctx, install));
  const hooks = write ? await hooksState(ctx, settingsFile) : { hooks: null, needsHooks: false, hooksFailure: null };
  return { install, needsMcp, notes, ...hooks };
}

function describe(state: State): string {
  const parts = [
    state.needsMcp && state.install.state === "cli" ? "register the MCP server" : "",
    state.needsHooks ? `add hooks to ${state.hooks?.settingsFile}` : "",
  ];
  return parts.filter((part) => part !== "").join(" and ");
}

async function plan(ctx: InitContext): Promise<StepPlan> {
  const state = await inspect(ctx);
  if (state === null) {
    const manual = `After installing Claude Code, run init again, or: ${mcpCommand(ctx)}`;
    return { state: "skipped", detail: "Claude Code is not installed", manual };
  }
  const noCli = state.needsMcp && state.install.state !== "cli";
  const manual = `The claude command is not on PATH. Register the MCP server by hand: ${mcpCommand(ctx)}`;
  const notes = noCli ? [...state.notes, manual] : state.notes;
  const detail = describe(state);
  const { hooksFailure } = state;
  if (hooksFailure !== null && detail === "") {
    throw noCli ? new StepFailure(hooksFailure.message, `${manual}\n  ${hooksFailure.manual}`) : hooksFailure;
  }
  if (detail !== "") return { state: "change", detail, notes };
  if (noCli) return { state: "skipped", detail: "the MCP server is not registered", manual, notes: state.notes };
  return { state: "present", detail: "already registered", notes };
}

/** The MCP server and the hooks do not depend on each other: both are tried, and both reported. */
async function apply(ctx: InitContext): Promise<void> {
  const state = await inspect(ctx);
  if (state === null) return;
  const failures: StepFailure[] = [];
  const attempt = async (work: () => Promise<unknown>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      if (!(error instanceof StepFailure)) throw error;
      failures.push(error);
    }
  };
  const { install, hooks, hooksFailure } = state;
  if (state.needsMcp && install.state === "cli") {
    const { stateFile } = claudePaths(ctx.env, ctx.userHome);
    const server = { exec: ctx.exec, claude: install.program, stateFile, nodePath: ctx.nodePath, entry: ctx.factaEntry };
    await attempt(() => forAgent(stateFile, mcpByHand(ctx), () => registerClaudeMcp(server)));
  }
  if (hooksFailure !== null) failures.push(hooksFailure);
  if (state.needsHooks && hooks !== null) {
    await attempt(() => forAgent(hooks.settingsFile, hooksByHand(ctx, hooks), () => applyHooks(hooks)));
  }
  if (failures.length > 0) throw combined(failures);
}

export const claudeCode: InitStep = { name: "claude-code", plan, apply };
