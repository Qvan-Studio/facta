import {
  CLAUDE_MCP_REMOVE_COMMAND,
  claudePaths,
  planHooksRemoval,
  readClaudeMcp,
  removeClaudeMcp,
  removeHooks,
  type ClaudeMcp,
  type ClaudePaths,
} from "../agents/claude-code.ts";
import { findExecutable } from "../agents/find-executable.ts";
import { combined, forAgent } from "../init-steps/agent-failure.ts";
import { StepFailure, type InitContext, type InitStep, type SkippedPlan, type StepPlan } from "../init-steps/contract.ts";
import { withVariables } from "../shell-word.ts";
import { otherProfileNotes } from "./other-profiles.ts";
import { ownsScript } from "./own.ts";

/* Claude Code: the MCP server through its CLI, the hooks in settings.json. */

/** With the profile this run was given: the shell it is pasted in may name none. */
function byHandCommand({ env, platform }: InitContext): string {
  const dir = env.CLAUDE_CONFIG_DIR;
  const profile = dir === undefined || dir === "" ? {} : { CLAUDE_CONFIG_DIR: dir };
  return `To remove the MCP server by hand: ${withVariables(profile, CLAUDE_MCP_REMOVE_COMMAND, platform)}`;
}

const hooksByHand = ({ settingsFile }: ClaudePaths): string => `Remove the hooks that run Facta from ${settingsFile}`;

const ANOTHER = "runs another Facta or something else, and is left as it is";

interface State {
  readonly files: ClaudePaths;
  /** The MCP server `facta` runs this home's install. */
  readonly ownServer: boolean;
  /** The `claude` program, looked up only when there is a server to remove. */
  readonly claude: string | null;
  readonly ownHooks: boolean;
  /** What could not be looked at. It does not hold back the rest. */
  readonly failures: readonly StepFailure[];
  readonly notes: readonly string[];
}

const isOwnServer = (server: ClaudeMcp, owns: (script: string) => boolean): boolean =>
  server.state === "registered" && server.args[0] !== undefined && owns(server.args[0]);

async function inspectHooks(ctx: InitContext, files: ClaudePaths) {
  const { settingsFile } = files;
  try {
    const hooks = await forAgent(settingsFile, hooksByHand(files), () => planHooksRemoval(settingsFile, ownsScript(ctx)));
    const notes = hooks.foreign.map((script) => `The hooks that run ${script} belong to another Facta and are left.`);
    return { own: hooks.own, notes, failures: [] };
  } catch (error) {
    if (!(error instanceof StepFailure)) throw error;
    return { own: false, notes: [], failures: [error] };
  }
}

async function inspect(ctx: InitContext): Promise<State> {
  const files = claudePaths(ctx.env, ctx.userHome);
  const server = await readClaudeMcp(files.stateFile);
  const ownServer = isOwnServer(server, ownsScript(ctx));
  const claude = ownServer ? await findExecutable("claude", ctx.env, ctx.platform) : null;
  const hooks = await inspectHooks(ctx, files);
  const unread = server.state === "unknown" ? [new StepFailure(`Cannot read ${files.stateFile}.`, byHandCommand(ctx))] : [];
  const foreign = server.state === "registered" && !ownServer ? [`The MCP server facta ${ANOTHER}.`] : [];
  const failures = [...unread, ...hooks.failures];
  const notes = [...foreign, ...hooks.notes, ...(await otherProfileNotes(ctx))];
  return { files, ownServer, claude, ownHooks: hooks.own, failures, notes };
}

const noProgram = (ctx: InitContext): SkippedPlan => ({
  state: "skipped",
  detail: "the claude command is not on PATH, so the MCP server is still registered",
  manual: byHandCommand(ctx),
});

async function plan(ctx: InitContext): Promise<StepPlan> {
  const { files, ownServer, claude, ownHooks, failures, notes } = await inspect(ctx);
  const server = claude === null ? "" : "the MCP server";
  const hooks = ownHooks ? `the hooks in ${files.settingsFile}` : "";
  const removed = [server, hooks].filter((part) => part !== "").join(" and ");
  const byHand = ownServer && claude === null;
  if (removed !== "") {
    return { state: "change", detail: `remove ${removed}`, notes: byHand ? [...notes, byHandCommand(ctx)] : notes };
  }
  // A failed step prints no notes, so the command goes with the failures.
  const unregistered = byHand ? [new StepFailure("The claude command is not on PATH.", byHandCommand(ctx))] : [];
  if (failures.length > 0) throw combined([...failures, ...unregistered]);
  if (byHand) return { ...noProgram(ctx), notes };
  return { state: "present", detail: `nothing registered in ${files.settingsFile}`, notes };
}

/** `claude` reports nothing reliable, so its state file says whether the server is gone. */
async function removeServer(ctx: InitContext, claude: string, stateFile: string): Promise<void> {
  const result = await removeClaudeMcp(ctx.exec, claude);
  if (!isOwnServer(await readClaudeMcp(stateFile), ownsScript(ctx))) return;
  const said = result.stderr.trim();
  throw new StepFailure(`The MCP server facta is still registered${said === "" ? "" : ` (${said})`}.`, byHandCommand(ctx));
}

/** The server and the hooks do not depend on each other: both are tried, and both reported. */
async function apply(ctx: InitContext): Promise<void> {
  const { files, claude, ownHooks, failures } = await inspect(ctx);
  const failed = [...failures];
  const attempt = async (work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      if (!(error instanceof StepFailure)) throw error;
      failed.push(error);
    }
  };
  if (claude !== null) await attempt(() => removeServer(ctx, claude, files.stateFile));
  if (ownHooks) {
    const { settingsFile } = files;
    await attempt(() => forAgent(settingsFile, hooksByHand(files), () => removeHooks(settingsFile, ownsScript(ctx))));
  }
  if (failed.length > 0) throw combined(failed);
}

export const claudeCode: InitStep = { name: "claude-code", plan, apply };
