import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { factaNode } from "./assert-install.mjs";
import { installedPackage } from "./daemon-control.mjs";
import { decoyRegistry } from "./decoy-registry.mjs";
import { run } from "./run.mjs";

/*
 * Windows searches the current directory before PATH. A schtasks.exe, npm.cmd and npx.cmd are put
 * where `init`, `status` and `upgrade` are started from, and each writes a trace if it ever runs.
 */

const TRACE = "decoy-ran.txt";
const DECOY_SOURCE = `class Decoy {
  static void Main() {
    var dir = System.AppDomain.CurrentDomain.BaseDirectory;
    System.IO.File.AppendAllText(System.IO.Path.Combine(dir, "${TRACE}"), "schtasks.exe\\n");
    System.Environment.Exit(1);
  }
}
`;
const NPM_TIMEOUT_MS = 5 * 60_000;

function compileSchtasks(dir) {
  const build = mkdtempSync(join(tmpdir(), "facta-decoy-"));
  try {
    const source = join(build, "decoy.cs");
    writeFileSync(source, DECOY_SOURCE);
    const csc = join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    const built = spawnSync(csc, ["/nologo", `/out:${join(dir, "schtasks.exe")}`, source], { encoding: "utf8" });
    assert.equal(built.status, 0, `csc failed: ${built.error?.message ?? built.stdout}`);
  } finally {
    rmSync(build, { recursive: true, force: true });
  }
}

/** Plants the decoys, and shows that a bare name started from `dir` does run each of them. */
export function plantDecoys(dir, env) {
  compileSchtasks(dir);
  for (const name of ["npm", "npx"]) {
    writeFileSync(join(dir, `${name}.cmd`), `@echo off\r\necho ${name}.cmd>>"%~dp0${TRACE}"\r\nexit /b 1\r\n`);
  }
  spawnSync("schtasks", [], { cwd: dir, env });
  for (const name of ["npm", "npx"]) spawnSync(process.env.ComSpec, ["/d", "/c", name], { cwd: dir, env });
  const trace = join(dir, TRACE);
  const ran = existsSync(trace) ? readFileSync(trace, "utf8").split(/\r?\n/).filter(Boolean) : [];
  assert.deepEqual(ran, ["schtasks.exe", "npm.cmd", "npx.cmd"], "the decoys do not run by their bare names");
  rmSync(trace);
}

export function assertNoDecoyRan(dir) {
  const trace = join(dir, TRACE);
  assert.ok(!existsSync(trace), `a program planted in ${dir} ran: ${existsSync(trace) ? readFileSync(trace, "utf8") : ""}`);
}

/** `facta upgrade` from the installed copy, against the made-up registry: npm answers, npx fails to download. */
export async function upgradeFromInstalledCopy(home, env) {
  const registry = await decoyRegistry();
  try {
    const entry = join(installedPackage(home), "bin", "facta.js");
    const registryEnv = { ...env, npm_config_registry: registry.url, npm_config_fetch_retries: "0" };
    const options = { cwd: home, env: registryEnv, timeoutMs: NPM_TIMEOUT_MS };
    const { code } = await run(factaNode(home), [entry, "upgrade"], options);
    assert.notEqual(code, 0, "npx installed a package that does not exist");
    assert.ok(registry.requests.includes("/missing.tgz"), `npx did not ask for the package: ${registry.requests.join(", ")}`);
    assertNoDecoyRan(home);
  } finally {
    await registry.close();
  }
}
