import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { renderClaudeCodeHooks, type ClaudeCodeHooks } from "../../hook/settings-template.ts";
import type { Exec, ExecResult } from "../exec.ts";
import { shellWord } from "../shell-word.ts";
import { findExecutable } from "./find-executable.ts";
import { AgentFileError, readJsonObject, readUserFile, renderJson, writeUserFile, type UserFile } from "./json-file.ts";

/*
 * Registering Facta with Claude Code: the MCP server through the `claude` CLI only (its state file
 * is read, never written), and the hooks by merging into settings.json.
 */

export interface ClaudePaths {
  readonly configDir: string;
  readonly settingsFile: string;
  readonly stateFile: string; // Claude Code's own file, where `claude mcp add` puts user servers
}

export function claudePaths(env: NodeJS.ProcessEnv, userHome: string): ClaudePaths {
  const override = env.CLAUDE_CONFIG_DIR || undefined;
  const configDir = override ?? join(userHome, ".claude");
  const stateFile = join(override ?? userHome, ".claude.json");
  return { configDir, settingsFile: join(configDir, "settings.json"), stateFile };
}

/** `no-cli`: there is a config directory, so the user gets the command to run by hand. */
export type ClaudeCodeInstall = { state: "cli"; program: string } | { state: "no-cli" } | { state: "absent" };

export async function detectClaudeCode(env: NodeJS.ProcessEnv, userHome: string, platform: NodeJS.Platform): Promise<ClaudeCodeInstall> {
  const program = await findExecutable("claude", env, platform);
  if (program !== null) return { state: "cli", program };
  const hasDir = await stat(claudePaths(env, userHome).configDir).then((info) => info.isDirectory(), () => false);
  return { state: hasDir ? "no-cli" : "absent" };
}

export interface ClaudeMcpServer {
  readonly nodePath: string;
  readonly entry: string;
}

export type ClaudeMcp =
  | { readonly state: "absent" }
  | { readonly state: "unknown" }
  | { readonly state: "registered"; readonly command: string; readonly args: readonly string[] };

const StateFile = z.looseObject({ mcpServers: z.record(z.string(), z.unknown()).optional() });
/** An entry of another shape (an HTTP server) reads as an empty command, which never matches. */
const StdioServer = z.looseObject({ command: z.string(), args: z.array(z.string()).default([]) }).catch({ command: "", args: [] });

export async function readClaudeMcp(stateFile: string): Promise<ClaudeMcp> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(stateFile, "utf8"));
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return { state: missing ? "absent" : "unknown" };
  }
  const parsed = StateFile.safeParse(value);
  if (!parsed.success) return { state: "unknown" };
  const entry = parsed.data.mcpServers?.facta;
  if (entry === undefined) return { state: "absent" };
  const { command, args } = StdioServer.parse(entry);
  return { state: "registered", command, args };
}

const serverArgs = (entry: string): string[] => [entry, "mcp", "--agent", "claude-code"];
const ADD_ARGS = ["mcp", "add", "--transport", "stdio", "--scope", "user", "facta", "--"];
const REMOVE_ARGS = ["mcp", "remove", "facta", "--scope", "user"];
export const CLAUDE_MCP_REMOVE_COMMAND = ["claude", ...REMOVE_ARGS].join(" ");

export async function removeClaudeMcp(exec: Exec, claude: string): Promise<ExecResult> {
  return exec(claude, REMOVE_ARGS);
}

export function matchesClaudeMcp(current: ClaudeMcp, { nodePath, entry }: ClaudeMcpServer): boolean {
  return current.state === "registered" && current.command === nodePath && isDeepStrictEqual(current.args, serverArgs(entry));
}

export class ClaudeCliError extends Error {
  constructor(command: string, stderr: string) {
    super(`claude ${command} failed: ${stderr.trim() || "no message"}`);
    this.name = "ClaudeCliError";
  }
}

export interface RegisterClaudeMcpOptions extends ClaudeMcpServer {
  readonly exec: Exec;
  readonly claude: string; // full path of the CLI
  readonly stateFile: string;
}

export async function registerClaudeMcp(options: RegisterClaudeMcpOptions): Promise<"present" | "added" | "replaced"> {
  const { exec, claude, nodePath, entry } = options;
  const current = await readClaudeMcp(options.stateFile);
  if (matchesClaudeMcp(current, options)) return "present";
  // A failed `remove` needs no handling: if the server is still there, `add` fails and says so.
  if (current.state !== "absent") await exec(claude, REMOVE_ARGS);
  const added = await exec(claude, [...ADD_ARGS, nodePath, ...serverArgs(entry)]);
  if (added.code !== 0) throw new ClaudeCliError("mcp add", added.stderr || added.stdout);
  return current.state === "registered" ? "replaced" : "added";
}

/** The registration as a line the user can paste. */
export function claudeMcpCommand({ nodePath, entry, platform = process.platform }: ClaudeMcpServer & { platform?: NodeJS.Platform }): string {
  const words = [nodePath, ...serverArgs(entry)].map((word) => shellWord(word, platform));
  return ["claude", ...ADD_ARGS, ...words].join(" ");
}

/** The first version that runs hooks with `args`; older ones run plain `node` and fail every event. */
export const MIN_CLAUDE_CODE_VERSION = "2.1.139";

/** The `<major>.<minor>.<patch>` that `claude --version` starts with. */
export function claudeVersion(versionOutput: string | null): string | null {
  return /^\s*(\d+\.\d+\.\d+)/.exec(versionOutput ?? "")?.[1] ?? null;
}

export function claudeCodeHookSupport(versionOutput: string | null): "supported" | "too_old" | "unknown" {
  const version = claudeVersion(versionOutput);
  if (version === null) return "unknown";
  return version.localeCompare(MIN_CLAUDE_CODE_VERSION, "en", { numeric: true }) < 0 ? "too_old" : "supported";
}

export async function readClaudeVersion(exec: Exec, claude: string): Promise<string | null> {
  const { code, stdout } = await exec(claude, ["--version"], { timeoutMs: 5_000 });
  return code === 0 ? stdout : null;
}

export interface HooksOptions extends ClaudeMcpServer {
  readonly settingsFile: string;
  readonly includeStop: boolean;
}

type Hooks = Record<string, unknown>;

const Handler = z.looseObject({ command: z.string(), args: z.tuple([z.string(), z.literal("hook")], z.string()) });
const Group = z.looseObject({ hooks: z.array(z.unknown()) });
/** The entry inside a Facta home; a global or project install of the package does not match. */
const INSTALLED_ENTRY = /\/(current|versions\/[^/]+)\/node_modules\/@qvan-studio\/facta\/bin\/facta\.js$/;
const NODE_NAME = /(^|[\\/])node(\.exe)?$/i;

function isFactaHandler(handler: unknown, { nodePath, entry }: ClaudeMcpServer): boolean {
  const parsed = Handler.safeParse(handler);
  if (!parsed.success) return false;
  const { command, args } = parsed.data;
  if (command !== nodePath && !NODE_NAME.test(command)) return false;
  return args[0] === entry || INSTALLED_ENTRY.test(args[0].replaceAll("\\", "/"));
}

const handlersOf = (group: unknown): unknown[] => {
  const parsed = Group.safeParse(group);
  return parsed.success ? parsed.data.hooks : [];
};

const factaHandlers = (groups: unknown, server: ClaudeMcpServer): unknown[] =>
  Array.isArray(groups) ? groups.flatMap(handlersOf).filter((handler) => isFactaHandler(handler, server)) : [];

type IsRemoved = (handler: unknown) => boolean;

/** The group without the handlers to remove: itself when it has none, nothing when that leaves it empty. */
function without(group: unknown, removed: IsRemoved): unknown[] {
  const handlers = handlersOf(group);
  const kept = handlers.filter((handler) => !removed(handler));
  if (kept.length === handlers.length) return [group];
  return kept.length === 0 ? [] : [{ ...(group as object), hooks: kept }];
}

/** Exactly the wanted handlers, once each, under their events. Order among the user's is free. */
function isRegistered(hooks: Hooks, wanted: ClaudeCodeHooks["hooks"], server: ClaudeMcpServer): boolean {
  const events = new Set([...Object.keys(hooks), ...Object.keys(wanted)]);
  return [...events].every((event) => isDeepStrictEqual(factaHandlers(hooks[event], server), (wanted[event] ?? []).flatMap(handlersOf)));
}

function mergeHooks(hooks: Hooks, wanted: ClaudeCodeHooks["hooks"], server: ClaudeMcpServer): Hooks {
  const kept = Object.entries(hooks).flatMap(([event, groups]): [string, unknown][] => {
    if (factaHandlers(groups, server).length === 0) return [[event, groups]];
    const rest = (groups as unknown[]).flatMap((group) => without(group, (handler) => isFactaHandler(handler, server)));
    return rest.length === 0 && wanted[event] === undefined ? [] : [[event, rest]];
  });
  const merged: Hooks = Object.fromEntries(kept);
  const added = Object.entries(wanted).map(([event, groups]) => [event, [...((merged[event] as unknown[] | undefined) ?? []), ...groups]]);
  return { ...merged, ...Object.fromEntries(added) };
}

/** The `hooks` of the file, refusing any shape that appending to would overwrite. */
function hooksOf(file: UserFile, settings: Record<string, unknown>, wanted: ClaudeCodeHooks["hooks"]): Hooks {
  const hooks = settings.hooks === undefined ? {} : settings.hooks;
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
    throw new AgentFileError(file.path, '"hooks" is not an object');
  }
  for (const event of Object.keys(wanted)) {
    const groups = (hooks as Hooks)[event];
    if (groups !== undefined && !Array.isArray(groups)) throw new AgentFileError(file.path, `"hooks.${event}" is not an array`);
  }
  return hooks as Hooks;
}

/** The new text of settings.json, or null when the hooks are already there. */
async function pendingHooks(options: HooksOptions): Promise<{ file: UserFile; text: string } | null> {
  const { nodePath, entry, includeStop } = options;
  const file = await readUserFile(options.settingsFile);
  const settings = readJsonObject(file);
  const wanted = renderClaudeCodeHooks({ program: nodePath, prefixArgs: [entry], includeStop }).hooks;
  const hooks = hooksOf(file, settings, wanted);
  if (isRegistered(hooks, wanted, options)) return null;
  return { file, text: renderJson({ ...settings, hooks: mergeHooks(hooks, wanted, options) }, file.eol) };
}

export async function planHooks(options: HooksOptions): Promise<"present" | "change"> {
  return (await pendingHooks(options)) === null ? "present" : "change";
}

/** Whether settings.json holds any hook of Facta's, wanted or not. */
export async function hasFactaHooks(options: HooksOptions): Promise<boolean> {
  const { hooks } = readJsonObject(await readUserFile(options.settingsFile));
  if (typeof hooks !== "object" || hooks === null) return false;
  return Object.values(hooks).some((groups) => factaHandlers(groups, options).length > 0);
}

export async function applyHooks(options: HooksOptions): Promise<void> {
  const pending = await pendingHooks(options);
  if (pending !== null) await writeUserFile(pending.file, pending.text);
}

/** Matches no path: with it, only the shape of a Facta install says that a handler is Facta's. */
const ANY_INSTALL: ClaudeMcpServer = { nodePath: "", entry: "" };

const scriptOf = (handler: unknown): string | null => Handler.safeParse(handler).data?.args[0] ?? null;

export interface HooksRemoval {
  /** A handler of this home is there. */
  readonly own: boolean;
  /** The scripts of other Facta installs, which stay. */
  readonly foreign: readonly string[];
}

type Owns = (script: string) => boolean;

const owned = (owns: Owns): IsRemoved => (handler) => {
  const script = scriptOf(handler);
  return script !== null && owns(script);
};

/** Null when the file holds no handler of this home, so that nothing gets rewritten. */
function withoutOwn(settings: Record<string, unknown>, removed: IsRemoved): Record<string, unknown> | null {
  const { hooks, ...rest } = settings;
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) return null;
  let changed = false;
  const kept = Object.entries(hooks).flatMap(([event, groups]): [string, unknown][] => {
    if (!Array.isArray(groups) || !groups.flatMap(handlersOf).some(removed)) return [[event, groups]];
    changed = true;
    const left = groups.flatMap((group) => without(group, removed));
    return left.length === 0 ? [] : [[event, left]];
  });
  if (!changed) return null;
  // `...settings` keeps `hooks` at its place among the user's keys.
  return kept.length === 0 ? rest : { ...settings, hooks: Object.fromEntries(kept) };
}

function foreignScripts(settings: Record<string, unknown>, owns: Owns): string[] {
  const { hooks } = settings;
  if (typeof hooks !== "object" || hooks === null) return [];
  const handlers = Object.values(hooks).flatMap((groups) => factaHandlers(groups, ANY_INSTALL));
  const scripts = handlers.map(scriptOf).filter((script): script is string => script !== null && !owns(script));
  return [...new Set(scripts)];
}

/** Throws `AgentFileError` when the file cannot be read as settings. Writes nothing. */
export async function planHooksRemoval(settingsFile: string, owns: Owns): Promise<HooksRemoval> {
  const settings = readJsonObject(await readUserFile(settingsFile));
  return { own: withoutOwn(settings, owned(owns)) !== null, foreign: foreignScripts(settings, owns) };
}

export async function removeHooks(settingsFile: string, owns: Owns): Promise<void> {
  const file = await readUserFile(settingsFile);
  const next = withoutOwn(readJsonObject(file), owned(owns));
  if (next !== null) await writeUserFile(file, renderJson(next, file.eol));
}
