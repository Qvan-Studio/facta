import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { installedPackage } from "./daemon-control.mjs";

/* What `facta init` must have done to the home, and what a second run must leave alone. */

const NODE_FILE = process.platform === "win32" ? "node.exe" : "node";

/** Facta's own Node, through `current`: what every agent must be told to run. */
export const factaNode = (home) => join(home, ".facta", "current", "bin", NODE_FILE);

/** What the user already had before `init`; both must survive it. */
export const USER_SETTINGS = `${JSON.stringify({ model: "opus", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "true" }] }] } }, null, 2)}\n`;
export const USER_CODEX_CONFIG = '# the user\'s own settings\n\n[mcp_servers.other]\ncommand = "other-tool"\n';

const text = (path) => readFileSync(path, "utf8");
const json = (path) => JSON.parse(text(path));

export function claudeAdds(home) {
  const calls = text(join(home, "fake-claude.log")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return calls.filter((args) => args[0] === "mcp" && args[1] === "add");
}

/** The installed version, after checking the layout under `.facta`. */
function checkLayout(home) {
  const facta = join(home, ".facta");
  if (process.platform !== "win32") {
    assert.equal(statSync(facta).mode & 0o777, 0o700, ".facta is not 0700");
    assert.equal(statSync(join(facta, "token")).mode & 0o777, 0o600, "token is not 0600");
  }
  const { version } = json(join(installedPackage(home), "package.json"));
  const versionDir = join(facta, "versions", version);
  assert.equal(realpathSync(join(facta, "current")), realpathSync(versionDir), "current does not point at the installed version");
  assert.ok(existsSync(join(versionDir, ".complete")), "the version has no .complete");
  const install = json(join(versionDir, "install.json"));
  assert.equal(realpathSync(install.factaHome), realpathSync(facta));
  // setup-node installs official builds, which are self-contained, so `init` must have copied it.
  assert.equal(install.nodePath, factaNode(home), "install.json's nodePath is not Facta's own Node");
  const reported = execFileSync(install.nodePath, ["-p", "process.versions.node"], { encoding: "utf8" }).trim();
  assert.equal(reported, process.versions.node, "Facta's Node is not the version that ran init");
  return { version, node: install.nodePath, entry: join(installedPackage(home), "bin", "facta.js") };
}

function checkClaudeCode(home, { node, entry }) {
  const args = [entry, "mcp", "--agent", "claude-code"];
  assert.deepEqual(claudeAdds(home), [["mcp", "add", "--transport", "stdio", "--scope", "user", "facta", "--", node, ...args]]);
  const server = json(join(home, ".claude.json")).mcpServers.facta;
  assert.deepEqual({ command: server.command, args: server.args }, { command: node, args });

  const settings = json(join(home, ".claude", "settings.json"));
  assert.equal(settings.model, "opus", "a setting of the user's was lost");
  assert.deepEqual(settings.hooks.PreToolUse, JSON.parse(USER_SETTINGS).hooks.PreToolUse, "a hook of the user's was changed");
  const factaEvents = { SessionStart: "session-start", UserPromptSubmit: "prompt", SessionEnd: "session-end" };
  assert.deepEqual(Object.keys(settings.hooks).sort(), ["PreToolUse", ...Object.keys(factaEvents)].sort());
  for (const [event, argument] of Object.entries(factaEvents)) {
    const handlers = settings.hooks[event].flatMap((group) => group.hooks);
    assert.deepEqual(handlers.map(({ command, args: own }) => ({ command, args: own })), [{ command: node, args: [entry, "hook", argument] }]);
  }
  assert.equal(text(join(home, ".claude", "settings.json.facta-backup")), USER_SETTINGS, "settings.json was not backed up");
}

async function checkCodex(home, { node, entry }) {
  const file = join(home, ".codex", "config.toml");
  const parserPath = createRequire(join(installedPackage(home), "package.json")).resolve("smol-toml");
  const { parse } = await import(pathToFileURL(parserPath).href);
  const { mcp_servers: servers } = parse(text(file));
  assert.equal(servers.facta.command, node);
  assert.deepEqual(servers.facta.args, [entry, "mcp", "--agent", "codex"]);
  assert.equal(servers.other.command, "other-tool", "another MCP server was lost");
  assert.ok(text(file).startsWith("# the user's own settings\n"), "a comment of the user's was lost");
  assert.equal(text(`${file}.facta-backup`), USER_CODEX_CONFIG, "config.toml was not backed up");
}

/** The hook's one file: nothing but Node built-ins to load, `node:http` not among them, and zod's license. */
function checkHookBundle(home) {
  const dist = join(installedPackage(home), "dist");
  const imports = [...text(join(dist, "hook-bundle.js")).matchAll(/(?:\bfrom|\bimport\s*\(|\bimport)\s*"([^"\n]+)"/g)].map(([, name]) => name);
  assert.ok(imports.length > 0, "found no import in the hook bundle");
  for (const name of imports) {
    assert.ok(isBuiltin(name), `the hook bundle imports ${name}`);
    assert.ok(!["http", "node:http"].includes(name), "the hook bundle loads node:http");
  }
  assert.match(text(join(dist, "hook-bundle.LICENSE")), /MIT License/, "zod's license is not beside the bundle");
}

/** Neither npx's cache nor an installed version may hold the GPU libraries of onnxruntime-node (#118). */
export function checkNoGpuLibraries(home) {
  for (const root of [join(home, "npm-cache", "_npx"), join(home, ".facta", "versions")]) {
    const paths = readdirSync(root, { recursive: true }).map((path) => path.replaceAll("\\", "/"));
    const binaries = paths.filter((path) => /(^|\/)node_modules\/onnxruntime-node\/bin\//.test(path));
    assert.ok(binaries.length > 0, `found no onnxruntime-node binaries in ${root}: nothing was checked`);
    const gpu = binaries.filter((path) => /\/libonnxruntime_providers_[^/]*$/.test(path));
    assert.deepEqual(gpu, [], `GPU libraries in ${root}: ${gpu.join(", ")}`);
  }
}

export async function checkInstall(home) {
  const install = checkLayout(home);
  checkNoGpuLibraries(home);
  checkHookBundle(home);
  checkClaudeCode(home, install);
  await checkCodex(home, install);
  return install;
}

/** Content and modification time of every file `init` writes: a rewrite shows even when nothing changed. */
export function snapshot(home, { version }) {
  const launcher = process.platform === "win32" ? "facta.cmd" : "facta";
  const files = [
    ".claude.json",
    ".claude/settings.json",
    ".codex/config.toml",
    ".facta/token",
    ".facta/config.json",
    ".facta/keys/device.json",
    `.facta/versions/${version}/install.json`,
    `.facta/versions/${version}/bin/${launcher}`,
    `.facta/versions/${version}/bin/${NODE_FILE}`,
    `.facta/versions/${version}/.complete`,
  ];
  const state = (file) => {
    const path = join(home, file);
    return `${createHash("sha256").update(readFileSync(path)).digest("hex")} ${statSync(path, { bigint: true }).mtimeNs}`;
  };
  return {
    files: Object.fromEntries(files.map((file) => [file, state(file)])),
    versions: readdirSync(join(home, ".facta", "versions")).sort(),
    current: readlinkSync(join(home, ".facta", "current")),
    claudeAdds: claudeAdds(home).length,
  };
}

/** No package is published, so npm must have taken the workspace dependencies from the tarballs given to npx. */
export function checkWorkspaceDepsFromTarballs(home) {
  const npx = join(home, "npm-cache", "_npx");
  const locks = readdirSync(npx).map((dir) => join(npx, dir, "node_modules", ".package-lock.json")).filter((path) => existsSync(path));
  for (const name of ["@qvan-studio/facta-protocol", "@qvan-studio/facta-relay"]) {
    const sources = locks.map((path) => json(path).packages[`node_modules/${name}`]?.resolved).filter(Boolean);
    assert.ok(sources.length > 0, `npx's cache does not list ${name}`);
    for (const source of sources) assert.match(source, /^file:/, `${name} came from ${source}`);
  }
}
