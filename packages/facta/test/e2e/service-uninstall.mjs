import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { USER_CODEX_CONFIG, USER_SETTINGS } from "./assert-install.mjs";
import { installedPackage } from "./daemon-control.mjs";
import { childEnv } from "./env.mjs";
import { assertServiceAllowed } from "./preflight.mjs";
import { run } from "./run.mjs";
import { assertNoServiceDefinition, factaStatus } from "./service-checks.mjs";

/*
 * Ends the E2E's service run: the installed `facta uninstall --yes` in `--home`, then a check that
 * nothing still points at the programs and that what the user had is as it was. Only e2e.yml runs it.
 */

const UNINSTALL_TIMEOUT_MS = 2 * 60_000;

const { values } = parseArgs({ options: { home: { type: "string" } } });
if (!values.home) throw new Error("Usage: service-uninstall.mjs --home <home>");
assertServiceAllowed();
const home = resolve(values.home);
// The same environment as the install had, with its fake `claude`.
const env = childEnv(home, [join(home, "fake-bin")]);
const current = join(home, ".facta", "current");
const read = (...path) => readFileSync(join(home, ...path), "utf8");

async function uninstall() {
  const { service } = await factaStatus(home, env);
  const launcher = join(current, "bin", process.platform === "win32" ? "facta.cmd" : "facta");
  const { code } = await run(launcher, ["uninstall", "--yes"], { cwd: home, env, timeoutMs: UNINSTALL_TIMEOUT_MS });
  assert.equal(code, 0, `facta uninstall exited ${code}`);
  return service.definitionPath;
}

function checkNothingPoints(definitionPath) {
  // Only a run with --service gets here, so there was a definition to remove.
  assert.ok(definitionPath !== null, "facta status named no service definition");
  assert.ok(!existsSync(definitionPath), `the service definition ${definitionPath} is still there`);
  // Both files end as the user had them, so they hold no hook or table of Facta's.
  assert.equal(read(".claude", "settings.json"), USER_SETTINGS, "settings.json is not as the user had it");
  assert.equal(read(".codex", "config.toml"), USER_CODEX_CONFIG, "config.toml is not as the user had it");
  assert.equal(JSON.parse(read(".claude.json")).mcpServers?.facta, undefined, "Claude Code still has the MCP server");
  // On Windows the version folder that was running may stay; the link to it may not.
  assert.equal(lstatSync(current, { throwIfNoEntry: false }), undefined, "current is still there");
}

if (existsSync(join(installedPackage(home), "bin", "facta.js"))) {
  checkNothingPoints(await uninstall());
  process.stdout.write("Uninstalled Facta.\n");
} else {
  assertNoServiceDefinition(home);
  process.stdout.write("Nothing installed; nothing to remove.\n");
}
