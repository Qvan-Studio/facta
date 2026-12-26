import { stat } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse, stringify, TomlError } from "smol-toml";
import { z } from "zod";
import { AgentFileError, readUserFile, writeUserFile, type Eol, type UserFile } from "./json-file.ts";
import { removeTables } from "./toml-table.ts";

/*
 * Registering Facta's MCP server in Codex's config.toml. Only `[mcp_servers.facta]` and its
 * subtables are rewritten; when that cannot be done safely, the user is asked to do it.
 */

export interface CodexMcpServer {
  readonly nodePath: string;
  readonly entry: string;
}

export interface CodexOptions extends CodexMcpServer {
  readonly configFile: string;
}

/** Codex waits 10 s by default; the shim may have to start the daemon first. */
const STARTUP_TIMEOUT_S = 20n;

const codexHome = (env: NodeJS.ProcessEnv, userHome: string): string => env.CODEX_HOME || join(userHome, ".codex");

export function codexConfigPath(env: NodeJS.ProcessEnv, userHome: string): string {
  return join(codexHome(env, userHome), "config.toml");
}

export function detectCodex(env: NodeJS.ProcessEnv, userHome: string): Promise<boolean> {
  return stat(codexHome(env, userHome)).then((info) => info.isDirectory(), () => false);
}

const serverArgs = (entry: string): string[] => [entry, "mcp", "--agent", "codex"];

type Table = Record<string, unknown>;

/** Integers as bigint, so large ones stay exact and `stringify` keeps them apart from floats. */
const parseToml = (text: string): Table => parse(text, { integersAsBigInt: true });

function render(facta: Table, eol: Eol): string {
  return stringify({ mcp_servers: { facta } }, { numbersAsFloat: true }).replaceAll("\n", eol);
}

const newTable = (old: Table, { nodePath, entry }: CodexMcpServer): Table => ({
  ...old,
  command: nodePath,
  args: serverArgs(entry),
  startup_timeout_sec: old.startup_timeout_sec ?? STARTUP_TIMEOUT_S,
});

/** The table as the user would paste it. */
export function codexSnippet(server: CodexMcpServer): string {
  return render(newTable({}, server), "\n");
}

interface Config {
  readonly file: UserFile;
  readonly document: Table;
}

async function readConfig(configFile: string): Promise<Config> {
  const file = await readUserFile(configFile);
  try {
    return { file, document: parseToml(file.text ?? "") };
  } catch (error) {
    // Only the line number: the parser's message quotes the file, which can hold secrets.
    const where = error instanceof TomlError ? ` (line ${error.line})` : "";
    throw new AgentFileError(configFile, `not valid TOML${where}`);
  }
}

const isTable = (value: unknown): value is Table =>
  typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);

const serversOf = (document: Table): Table => (isTable(document.mcp_servers) ? document.mcp_servers : {});

/** An entry of another shape reads as an empty command, which never matches. */
const StdioServer = z.looseObject({ command: z.string(), args: z.array(z.string()).default([]) }).catch({ command: "", args: [] });

export type CodexMcp =
  | { readonly state: "absent" }
  | { readonly state: "registered"; readonly command: string; readonly args: readonly string[] };

function registration(document: Table): CodexMcp {
  const facta = serversOf(document).facta;
  if (facta === undefined) return { state: "absent" };
  const { command, args } = StdioServer.parse(facta);
  return { state: "registered", command, args };
}

/** Throws `AgentFileError` when the file is not valid TOML. */
export async function readCodexMcp(configFile: string): Promise<CodexMcp> {
  return registration((await readConfig(configFile)).document);
}

/** Everything that is not Facta's, to compare before and after. Parsed tables have no prototype, so both sides are copied. */
function others(document: Table): Table {
  const { mcp_servers: servers, ...rest } = document;
  const { facta: _facta, ...kept } = isTable(servers) ? servers : {};
  return Object.keys(kept).length === 0 ? rest : { ...rest, mcp_servers: kept };
}

/** The new text, or null when removing and appending tables would not give exactly the wanted change. */
function rewrite({ file, document }: Config, server: CodexMcpServer): string | null {
  const old = serversOf(document).facta ?? {};
  if (!isTable(old)) return null;
  // Codex refuses the keys of an HTTP server (`url`, its headers and token) next to a command.
  const table = newTable("url" in old ? {} : old, server);
  const rest = removeTables(file.text ?? "", ["mcp_servers", "facta"]).replace(/[\r\n]+$/, "");
  const text = `${rest === "" ? "" : `${rest}${file.eol}${file.eol}`}${render(table, file.eol)}`;
  let result: Table;
  try {
    result = parseToml(text);
  } catch {
    return null; // an inline table or dotted keys define it, so a header cannot
  }
  const unchanged = isDeepStrictEqual(others(result), others(document));
  const wanted = serversOf(parseToml(render(table, "\n"))).facta;
  return unchanged && isDeepStrictEqual(serversOf(result).facta, wanted) ? text : null;
}

export type CodexPlan =
  | { readonly state: "present" }
  | { readonly state: "change" }
  | { readonly state: "manual"; readonly reason: string };

type Pending = Exclude<CodexPlan, { state: "change" }> | { state: "change"; file: UserFile; text: string };

async function pending(options: CodexOptions): Promise<Pending> {
  const config = await readConfig(options.configFile);
  const current = registration(config.document);
  const { nodePath, entry } = options;
  if (current.state === "registered" && current.command === nodePath && isDeepStrictEqual(current.args, serverArgs(entry))) {
    return { state: "present" };
  }
  const text = rewrite(config, options);
  if (text !== null) return { state: "change", file: config.file, text };
  return { state: "manual", reason: new AgentFileError(options.configFile, "cannot edit [mcp_servers.facta] safely").message };
}

export async function planCodex(options: CodexOptions): Promise<CodexPlan> {
  const next = await pending(options);
  return next.state === "change" ? { state: "change" } : next;
}

/** Throws `AgentFileError` when `planCodex` says `manual`. */
export async function applyCodex(options: CodexOptions): Promise<void> {
  const next = await pending(options);
  if (next.state === "manual") throw new AgentFileError(options.configFile, "cannot edit [mcp_servers.facta] safely");
  if (next.state === "change") await writeUserFile(next.file, next.text);
}

export type CodexRemovalPlan =
  | { readonly state: "absent" }
  /** The server runs something else than this home's install; `script` is what it runs, if it runs one. */
  | { readonly state: "foreign"; readonly script: string | null }
  | { readonly state: "change" }
  | { readonly state: "manual"; readonly reason: string };

type Removal = Exclude<CodexRemovalPlan, { state: "change" }> | { state: "change"; file: UserFile; text: string };

/** The text without Facta's tables, or null when removing them would not give exactly that change. */
function withoutTables({ file, document }: Config): string | null {
  const before = file.text ?? "";
  let text = removeTables(before, ["mcp_servers", "facta"]);
  // At the end of the file, the blank line that set the table apart goes with it.
  if (before.startsWith(text)) text = text.replace(/(\r?\n)(?:\r?\n)+$/, "$1");
  if (text.trim() === "") text = "";
  let result: Table;
  try {
    result = parseToml(text);
  } catch {
    return null;
  }
  const gone = serversOf(result).facta === undefined;
  return gone && isDeepStrictEqual(others(result), others(document)) ? text : null;
}

async function removal(configFile: string, owns: (script: string) => boolean): Promise<Removal> {
  const config = await readConfig(configFile);
  const current = registration(config.document);
  if (current.state === "absent") return current;
  const script = current.args[0] ?? null;
  if (script === null || !owns(script)) return { state: "foreign", script };
  const text = withoutTables(config);
  if (text !== null) return { state: "change", file: config.file, text };
  return { state: "manual", reason: new AgentFileError(configFile, "cannot edit [mcp_servers.facta] safely").message };
}

/** Throws `AgentFileError` when the file is not valid TOML. Writes nothing. */
export async function planCodexRemoval(configFile: string, owns: (script: string) => boolean): Promise<CodexRemovalPlan> {
  const next = await removal(configFile, owns);
  return next.state === "change" ? { state: "change" } : next;
}

/** Throws `AgentFileError` when `planCodexRemoval` says `manual`. */
export async function removeCodex(configFile: string, owns: (script: string) => boolean): Promise<void> {
  const next = await removal(configFile, owns);
  if (next.state === "manual") throw new AgentFileError(configFile, "cannot edit [mcp_servers.facta] safely");
  if (next.state === "change") await writeUserFile(next.file, next.text);
}
