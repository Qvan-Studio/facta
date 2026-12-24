import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { findOnPath } from "./env.mjs";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { factaNode } from "./assert-install.mjs";
import { daemonPid, installedPackage, shutdownDaemon, waitForIndexing } from "./daemon-control.mjs";

/*
 * A memory saved through Claude Code's registration is recalled through Codex's and shows up in the
 * SessionStart hook, with every Facta process behind netguard.cjs. The agents' servers and the hook
 * get a PATH with no Node on it: only this driver runs on the job's Node. Run it from a directory that has
 * @modelcontextprotocol/client, with NODE_OPTIONS preloading the guard:
 *
 *   node agents-share-memory.mjs --home <home `facta init` set up>
 */

const TEXT = "Use pnpm in this repo";
const QUERY = "which package manager does this repo use";
const HOOK_TIMEOUT_MS = 30_000;

const home = resolve(parseArgs({ options: { home: { type: "string" } } }).values.home);
const repo = join(home, "work", "widgets");
const log = process.env.NETGUARD_LOG;

/** An empty directory as the whole PATH: what a user has once their own Node is gone. */
const noNode = join(home, "no-node");
mkdirSync(noNode, { recursive: true });

/** What the SDK and the hook pass on; the SDK alone would leave the guard's two out. */
const env = {
  ...Object.fromEntries(["HOME", "USERPROFILE", "NODE_OPTIONS", "NETGUARD_LOG"].map((name) => [name, process.env[name] ?? ""])),
  PATH: noNode,
};
/** This process's environment without its PATH, which Windows may spell `Path`. */
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PATH"));

const readText = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
};

/** An empty log at the end means nothing unless the guard is shown to work first. */
async function proveGuard() {
  assert.match(process.env.NODE_OPTIONS ?? "", /netguard\.cjs/, "NODE_OPTIONS does not preload netguard.cjs");
  await assert.rejects(fetch("https://example.com"), "the guard let an outbound request through");
  assert.match(readText(log), new RegExp(`^blocked ${process.pid} \\S+ example\\.com$`, "m"), "the blocked request was not logged");
  writeFileSync(log, "");
}

/** The command and args of the last `claude mcp add`, as the fake CLI logged them. */
function claudeServer() {
  const calls = readText(join(home, "fake-claude.log")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const added = calls.findLast((args) => args[0] === "mcp" && args[1] === "add");
  assert.ok(added, "`claude mcp add` was never run");
  const [command, ...args] = added.slice(added.indexOf("--") + 1);
  return { command, args };
}

/** The TOML parser comes from the installed package: the driver has none. */
async function codexServer() {
  const parserPath = createRequire(join(installedPackage(home), "package.json")).resolve("smol-toml");
  const { parse } = await import(pathToFileURL(parserPath).href);
  const { command, args } = parse(readText(join(home, ".codex", "config.toml"))).mcp_servers.facta;
  return { command, args };
}

/** Starts the registered server, calls one tool and closes it; returns its text and the shim's pid. */
async function callTool(server, name, args) {
  const transport = new StdioClientTransport({ ...server, cwd: repo, env });
  const client = new Client({ name: "facta-e2e", version: "0.0.0" });
  await client.connect(transport);
  const pid = transport.pid;
  try {
    const reply = await client.callTool({ name, arguments: args });
    const text = reply.content.map((part) => part.text ?? "").join("\n");
    assert.ok(!reply.isError, `${name} failed: ${text}`);
    return { text, pid };
  } finally {
    await client.close();
  }
}

/** Runs the registered SessionStart handler the way Claude Code does: command and args, no shell. */
function sessionStart() {
  const settings = JSON.parse(readText(join(home, ".claude", "settings.json")));
  const handlers = settings.hooks.SessionStart.flatMap((group) => group.hooks);
  const hook = handlers.find((handler) => handler.args?.includes("session-start"));
  assert.ok(hook, "settings.json has no SessionStart handler of Facta's");
  const input = { session_id: "e2e-session", transcript_path: join(home, "transcript.jsonl"), cwd: repo, hook_event_name: "SessionStart", source: "startup" };
  const child = spawn(hook.command, hook.args, { cwd: repo, env: { ...inherited, ...env, FACTA_HOOK_DEBUG: "1" }, stdio: ["pipe", "pipe", "inherit"], timeout: HOOK_TIMEOUT_MS });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => void (stdout += chunk));
  child.stdin.end(JSON.stringify(input));
  return new Promise((done, fail) => {
    child.once("error", fail);
    child.once("close", (code) => done({ code, stdout, pid: child.pid }));
  });
}

async function timed(label, work) {
  const started = Date.now();
  const result = await work();
  process.stdout.write(`scenario: ${label} (${Date.now() - started} ms)\n`);
  return result;
}

async function share() {
  assert.equal(findOnPath("node", env), null, "the agents' PATH still has a Node");
  for (const server of [claudeServer(), await codexServer()]) assert.equal(server.command, factaNode(home));
  const saved = await timed("remember through Claude Code's server", () => callTool(claudeServer(), "remember", { text: TEXT }));
  assert.match(saved.text, /acme\/widgets/, "the memory was not saved in the repository's scope");
  const daemon = await daemonPid(home);
  await timed("the daemon embedded it", () => waitForIndexing(home));

  const server = await codexServer();
  const recalled = await timed("recall through Codex's server", () => callTool(server, "recall", { query: QUERY }));
  assert.ok(recalled.text.includes(TEXT), `recall did not return the memory: ${recalled.text}`);

  const hook = await timed("SessionStart hook", sessionStart);
  assert.equal(hook.code, 0);
  assert.ok(hook.stdout !== "", "the hook printed nothing");
  const context = JSON.parse(hook.stdout).hookSpecificOutput.additionalContext;
  assert.ok(context.includes(TEXT), `the hook's context does not hold the memory: ${context}`);
  return { "Claude Code's shim": saved.pid, "Codex's shim": recalled.pid, "the hook": hook.pid, "the daemon": daemon };
}

await proveGuard();
let processes;
try {
  processes = await share();
} finally {
  await shutdownDaemon(home);
}
const loaded = readText(`${log}.loaded`);
for (const [who, pid] of Object.entries(processes)) {
  assert.match(loaded, new RegExp(`^loaded ${pid} `, "m"), `${who} (pid ${pid}) did not load the network guard`);
}
assert.equal(readText(log), "", "a Facta process tried to reach the network");
process.stdout.write(`scenario: passed; guarded processes: ${JSON.stringify(processes)}; no outbound attempt\n`);
