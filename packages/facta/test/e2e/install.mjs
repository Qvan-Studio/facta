import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkInstall, checkWorkspaceDepsFromTarballs, snapshot, USER_CODEX_CONFIG, USER_SETTINGS } from "./assert-install.mjs";
import { daemonPid, shutdownDaemon } from "./daemon-control.mjs";
import { childEnv, findOnPath, nodeOptionsRequire } from "./env.mjs";
import { checkViewer } from "./check-viewer.mjs";
import { withNpmLog } from "./npm-log.mjs";
import { assertFreshUserHome, assertServiceAllowed, assertUsableHome, findTarballs } from "./preflight.mjs";
import { printedCommands, runPrinted } from "./printed-command.mjs";
import { run } from "./run.mjs";
import { assertSystemdRunsDaemon, checkRunning, checkUpgrade, definitionState, guardService, installedVersion } from "./service-checks.mjs";
import { assertNoDecoyRan, plantDecoys, upgradeFromInstalledCopy } from "./windows-decoys.mjs";

/*
 * The install end-to-end test (.github/workflows/e2e.yml, issue #26 "E2E job"):
 *
 *   node packages/facta/test/e2e/install.mjs --packages <dir with the .tgz files> --home <new dir>
 *
 * It installs the packed package with npx into a temporary home, with network; checks what `init`
 * did; runs `init` again; then runs agents-share-memory.mjs with the network blocked. The home
 * keeps its logs: delete it afterwards. On Windows the home, where those commands start, also holds
 * decoy programs that must never run (windows-decoys.mjs).
 *
 * `--service --newer <dir with a newer facta .tgz>` (GitHub Actions only, issue #27) goes on to
 * register the real user service and to upgrade. With `--user-home`, where the home is a dedicated
 * user's own (the systemd user manager follows no other), the run is split so that the workflow can
 * block that user's network in between: `--phase install`, then `scenario`, then `upgrade`.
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

function succeed(program, args, options) {
  return withNpmLog(program, options.env, async () => {
    const result = await run(program, args, options);
    assert.equal(result.code, 0, `${program} ${args.join(" ")} exited ${result.code}`);
    return result;
  });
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

function init(home, env, tarballs, { service = false } = {}) {
  const packages = tarballs.map((tarball) => `--package=${tarball}`);
  const args = ["--yes", "--ignore-scripts", ...packages, "facta", "init", "--yes", ...(service ? [] : ["--no-service"])];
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

/** The command `init` ends with must work as printed, in every shell it could be pasted into. */
async function checkStatus(home, env, initOutput) {
  for (const { code, stdout } of await runPrinted(printedCommands(initOutput), { cwd: home, env })) {
    assert.equal(code, 0, `the printed command exited ${code}`);
    assert.match(stdout, /claude code {2}MCP registered/, "status does not show Claude Code's registration");
  }
}

/** Installs without the service, checks, installs again and shares a memory offline. */
async function installAndShare(home, env, tarballs) {
  try {
    const first = await step("facta init", () => init(home, env, tarballs));
    const installed = await step("check what init did", () => checkInstall(home));
    await step("run the command init ends with", () => checkStatus(home, env, first.stdout));
    const before = snapshot(home, installed);
    await step("facta init again", () => init(home, env, tarballs));
    assert.deepEqual(snapshot(home, installed), before, "the second init changed something");
    if (process.platform === "win32") await step("facta upgrade from the installed copy", () => upgradeFromInstalledCopy(home, env));
    checkWorkspaceDepsFromTarballs(home);
    await step("share a memory with the network blocked", () => shareMemory(home, env));
    await step("open the viewer", () => checkViewer(home, env));
  } finally {
    await shutdownDaemon(home);
  }
}

/** `init` with the service, and a second one that must leave it alone. */
async function installService(home, env, tarballs) {
  await step("facta init with the service", () => init(home, env, tarballs, { service: true }));
  const service = await checkRunning(home, env, installedVersion(home));
  const before = { definition: definitionState(service.definitionPath), pid: await daemonPid(home) };
  const again = await step("facta init again, with the service", () => init(home, env, tarballs, { service: true }));
  assert.doesNotMatch(again.stdout, /^→ service /m, "the second init touched the service");
  assert.deepEqual({ definition: definitionState(service.definitionPath), pid: await daemonPid(home) }, before, "the service was reloaded");
}

function upgrade(home, env, tarballs, newer) {
  const [, ...dependencies] = tarballs;
  return step("facta upgrade", () => checkUpgrade(home, env, program("npx", env), { newer, dependencies }));
}

async function uninstallService(home, env) {
  await succeed(process.execPath, [join(E2E, "service-uninstall.mjs"), "--home", home], { env, cwd: home });
}

/** The whole run in a temporary home; with `--service`, the real service after it. */
async function runAll(home, env, tarballs, { service, newer }) {
  const windows = process.platform === "win32";
  if (windows) await step("plant decoy programs where the commands start", () => plantDecoys(home, env));
  await installAndShare(home, env, tarballs);
  if (service) {
    try {
      await installService(home, env, tarballs);
      await upgrade(home, env, tarballs, newer);
    } finally {
      await uninstallService(home, env);
    }
  }
  if (windows) assertNoDecoyRan(home);
}

/** One phase of the `--user-home` run. The workflow removes the service afterwards, also on failure. */
async function runPhase(phase, home, env, tarballs, newer) {
  if (phase === "install") {
    await installService(home, env, tarballs);
    await step("check what init did", () => checkInstall(home));
    checkWorkspaceDepsFromTarballs(home);
    await assertSystemdRunsDaemon(env);
  } else if (phase === "scenario") {
    await step("restart the service behind the network guard", () => guardService(home, env));
    await step("share a memory through the service's daemon, offline", () => shareMemory(home, env));
  } else if (phase === "upgrade") {
    // The scenario stopped the daemon: `upgrade` has to bring one up again through the service.
    await upgrade(home, env, tarballs, newer);
  } else {
    throw new Error(`--phase must be install, scenario or upgrade, not ${phase}`);
  }
}

function options() {
  const text = { type: "string" };
  const flag = { type: "boolean" };
  const { values } = parseArgs({
    options: { packages: text, home: text, newer: text, phase: text, service: flag, "user-home": flag },
  });
  if (!values.packages || !values.home) throw new Error("Usage: install.mjs --packages <dir with the .tgz files> --home <new dir>");
  if (values.service) assertServiceAllowed();
  if (values.service && !values.newer) throw new Error("--service needs --newer <dir with a newer facta .tgz>");
  if ((values["user-home"] || values.phase) && !(values.service && values["user-home"] && values.phase)) {
    throw new Error("--user-home, --phase and --service go together");
  }
  return values;
}

async function main() {
  const values = options();
  const tarballs = findTarballs(resolve(values.packages));
  const userHome = values["user-home"] === true;
  const first = !userHome || values.phase === "install";
  if (first) (userHome ? assertFreshUserHome : assertUsableHome)(resolve(values.home));
  mkdirSync(resolve(values.home), { recursive: true });
  const home = realpathSync(resolve(values.home));
  const fakeBin = installFakeClaude(home);
  const env = childEnv(home, [fakeBin]);
  assert.equal(program("claude", env), join(fakeBin, process.platform === "win32" ? "claude.cmd" : "claude"), "the fake claude is not first on PATH");

  if (first) await step("prepare the home", () => prepare(home, env));
  const newer = values.newer === undefined ? undefined : resolve(values.newer);
  if (userHome) await runPhase(values.phase, home, env, tarballs, newer);
  else await runAll(home, env, tarballs, { service: values.service === true, newer });
  process.stdout.write("\nThe install E2E passed.\n");
}

await main();
