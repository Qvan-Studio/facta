import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { factaNode } from "./assert-install.mjs";
import { daemonPid, installedPackage } from "./daemon-control.mjs";
import { nodeOptionsRequire } from "./env.mjs";
import { withNpmLog } from "./npm-log.mjs";
import { run } from "./run.mjs";

/* What the install E2E checks about the real user service. Only e2e.yml reaches any of this. */

const RUNNING_WITHIN_MS = 60_000;
const UPGRADE_TIMEOUT_MS = 20 * 60_000;
const UNIT = "facta.service";

function succeed(program, args, options) {
  return withNpmLog(program, options.env, async () => {
    const result = await run(program, args, options);
    assert.equal(result.code, 0, `${program} ${args.join(" ")} exited ${result.code}`);
    return result;
  });
}

/** `facta status --json` of the installed copy. */
export async function factaStatus(home, env) {
  const entry = join(installedPackage(home), "bin", "facta.js");
  const { stdout } = await succeed(factaNode(home), [entry, "status", "--json"], { cwd: home, env, quiet: true });
  return JSON.parse(stdout);
}

export function installedVersion(home) {
  return JSON.parse(readFileSync(join(installedPackage(home), "package.json"), "utf8")).version;
}

/** The service runs this home's daemon of the given version. */
export async function checkRunning(home, env, version) {
  const status = await factaStatus(home, env);
  assert.equal(status.service.state, "running", `the service is ${status.service.state}`);
  assert.equal(status.daemon.daemonVersion, version);
  assert.equal(status.install.current, version);
  return status.service;
}

/** Where each platform's definition lies in a home that sets neither XDG_CONFIG_HOME nor FACTA_HOME. */
const DEFINITIONS = [
  ["Library", "LaunchAgents", "io.github.qvan-studio.facta.plist"],
  [".config", "systemd", "user", UNIT],
  [".facta", "service", "facta-task.xml"],
];

/** For a home without an installed package: no program can be asked, so the files are looked for. */
export function assertNoServiceDefinition(home) {
  for (const parts of DEFINITIONS) {
    const path = join(home, ...parts);
    assert.ok(!existsSync(path), `the service definition ${path} is left, without an installed package`);
  }
}

/** Content and modification time: a rewrite shows even when nothing changed. */
export function definitionState(path) {
  return `${createHash("sha256").update(readFileSync(path)).digest("hex")} ${statSync(path, { bigint: true }).mtimeNs}`;
}

/** The tarball of the newer package. */
export function findNewer(dir) {
  const names = readdirSync(dir).filter((name) => /^qvan-studio-facta-\d.*\.tgz$/.test(name));
  assert.equal(names.length, 1, `Expected one newer Facta tarball in ${dir}, found ${names.length}`);
  return { tarball: resolve(dir, names[0]), version: names[0].slice("qvan-studio-facta-".length, -".tgz".length) };
}

/** `facta upgrade` from a newer package: a new daemon under the service, and `current` on it. */
export async function checkUpgrade(home, env, npx, { newer, dependencies }) {
  const { tarball, version } = findNewer(newer);
  const packages = [tarball, ...dependencies].map((path) => `--package=${path}`);
  const args = ["--yes", "--ignore-scripts", ...packages, "facta", "upgrade"];
  await succeed(npx, args, { cwd: home, env, timeoutMs: UPGRADE_TIMEOUT_MS });
  await checkRunning(home, env, version);
  const facta = join(home, ".facta");
  assert.equal(realpathSync(join(facta, "current")), realpathSync(join(facta, "versions", version)));
}

async function waitForService(home, env) {
  const deadline = Date.now() + RUNNING_WITHIN_MS;
  while ((await factaStatus(home, env)).service.state !== "running") {
    assert.ok(Date.now() < deadline, "the service did not come back");
    await new Promise((done) => setTimeout(done, 500));
  }
}

/** Linux: the daemon that answers is the unit's main process. */
export async function assertSystemdRunsDaemon(env) {
  const args = ["--user", "show", "--property=MainPID", "--value", UNIT];
  const { stdout } = await succeed("systemctl", args, { env, quiet: true });
  assert.equal(Number(stdout.trim()), await daemonPid(env.HOME), "the daemon is not the one systemd started");
}

/** Linux: restarts the unit with the in-process network guard in the user manager's environment. */
export async function guardService(home, env) {
  const guard = nodeOptionsRequire(join(home, "driver", "netguard.cjs"));
  const variables = [`NODE_OPTIONS=${guard}`, `NETGUARD_LOG=${join(home, "netguard.log")}`];
  await succeed("systemctl", ["--user", "set-environment", ...variables], { env });
  await succeed("systemctl", ["--user", "restart", UNIT], { env });
  await waitForService(home, env);
  await assertSystemdRunsDaemon(env);
}
