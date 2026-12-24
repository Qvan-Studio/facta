import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkInstall, checkProtocolFromTarball, snapshot, USER_CODEX_CONFIG, USER_SETTINGS } from "./assert-install.mjs";
import { shutdownDaemon } from "./daemon-control.mjs";
import { childEnv, findOnPath, nodeOptionsRequire } from "./env.mjs";
import { assertUsableHome, findTarballs } from "./preflight.mjs";
import { run } from "./run.mjs";

/*
 * The install end-to-end test (.github/workflows/e2e.yml, issue #26 "E2E job"):
 *
 *   node packages/facta/test/e2e/install.mjs --packages <dir with the .tgz files> --home <new dir>
 *
 * It installs the packed package with npx into a temporary home, with network; checks what `init`
 * did; runs `init` again; then runs agents-share-memory.mjs with the network blocked. The home
 * keeps its logs: delete it afterwards.
 */

const E2E = fileURLToPath(new URL(".", import.meta.url));
const INIT_TIMEOUT_MS = 20 * 60_000; // every dependency and the model, on a slow runner
const NPM_TIMEOUT_MS = 5 * 60_000;
const SCENARIO_TIMEOUT_MS = 5 * 60_000;
/** Copied into the driver directory, where the MCP client they import is installed. */
const DRIVER_FILES = ["netguard.cjs", "agents-share-memory.mjs", "assert-install.mjs", "daemon-control.mjs", "env.mjs"];

async function step(label, work) {
  process.stdout.write(`\n== ${label}\n`);
  const started = Date.now();
  const result = await work();
  process.stdout.write(`== ${label}: done in ${Math.round((Date.now() - started) / 1000)} s\n`);
  return result;
}

async function succeed(program, args, options) {
  const result = await run(program, args, options);
  assert.equal(result.code, 0, `${program} ${args.join(" ")} exited ${result.code}`);
  return result;
}

function program(name, env) {
  const found = findOnPath(name, env);
  assert.ok(found, `${name} is not on PATH`);
  return found;
}

/** The fake `claude`, put first on PATH from a copy inside the home. */
function installFakeClaude(home) {
  const dir = join(home, "fake-bin");
  mkdirSync(dir, { recursive: true });
  for (const file of ["claude", "claude.cmd", "fake-claude.mjs"]) copyFileSync(join(E2E, "fake-bin", file), join(dir, file));
  chmodSync(join(dir, "claude"), 0o755);
  return dir;
}

async function prepare(home, env) {
  for (const dir of [".claude", ".codex", "driver", "work/widgets"]) mkdirSync(join(home, dir), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), USER_SETTINGS);
  writeFileSync(join(home, ".codex", "config.toml"), USER_CODEX_CONFIG);
  const git = (...args) => succeed(program("git", env), args, { cwd: join(home, "work", "widgets"), env });
  await git("init", "--quiet");
  await git("remote", "add", "origin", "https://github.com/acme/widgets.git"); // made up, never fetched
  const manifest = JSON.parse(readFileSync(join(E2E, "..", "..", "package.json"), "utf8"));
  const client = `@modelcontextprotocol/client@${manifest.devDependencies["@modelcontextprotocol/client"]}`;
  const driver = join(home, "driver");
  await succeed(program("npm", env), ["install", "--no-audit", "--no-fund", client], { cwd: driver, env, timeoutMs: NPM_TIMEOUT_MS });
  for (const file of DRIVER_FILES) copyFileSync(join(E2E, file), join(driver, file));
}

function init(home, env, tarballs) {
  const packages = tarballs.map((tarball) => `--package=${tarball}`);
  const args = ["--yes", ...packages, "facta", "init", "--yes", "--no-service"];
  return succeed(program("npx", env), args, { cwd: home, env, timeoutMs: INIT_TIMEOUT_MS });
}

function shareMemory(home, env) {
  const guarded = {
    ...env,
    NODE_OPTIONS: nodeOptionsRequire(join(home, "driver", "netguard.cjs")),
    NETGUARD_LOG: join(home, "netguard.log"),
  };
  const script = join(home, "driver", "agents-share-memory.mjs");
  return succeed(process.execPath, [script, "--home", home], { cwd: join(home, "driver"), env: guarded, timeoutMs: SCENARIO_TIMEOUT_MS });
}

async function main() {
  const { values } = parseArgs({ options: { packages: { type: "string" }, home: { type: "string" } } });
  if (!values.packages || !values.home) throw new Error("Usage: install.mjs --packages <dir with the .tgz files> --home <new dir>");
  const tarballs = findTarballs(resolve(values.packages));
  assertUsableHome(resolve(values.home));
  mkdirSync(resolve(values.home), { recursive: true });
  const home = realpathSync(resolve(values.home));
  const fakeBin = installFakeClaude(home);
  const env = childEnv(home, [fakeBin]);
  assert.equal(program("claude", env), join(fakeBin, process.platform === "win32" ? "claude.cmd" : "claude"), "the fake claude is not first on PATH");

  await step("prepare the home", () => prepare(home, env));
  try {
    await step("facta init", () => init(home, env, tarballs));
    const installed = await step("check what init did", () => checkInstall(home));
    const before = snapshot(home, installed);
    await step("facta init again", () => init(home, env, tarballs));
    assert.deepEqual(snapshot(home, installed), before, "the second init changed something");
    checkProtocolFromTarball(home);
    await step("share a memory with the network blocked", () => shareMemory(home, env));
    process.stdout.write("\nThe install E2E passed.\n");
  } finally {
    await shutdownDaemon(home);
  }
}

await main();
