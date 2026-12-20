// node --test scripts/*.test.mjs
// finalize.mjs + gate.mjs: the exit code of the spike process has to agree with its printed result.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CHECKS = ["open", "fts5", "vec_load", "vec_knn", "model_load", "embed"];
const EXPECT_VEC = ["--expect-fail", "vec_load,vec_knn"];

function runCase({ failing = [], exitCode, gateArgs = [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "facta-finalize-"));
  const file = (name) => path.join(dir, name);
  const checks = Object.fromEntries(CHECKS.map((n) => [n, { ok: !failing.includes(n), ms: 1 }]));
  fs.writeFileSync(file("stdout.txt"), `${JSON.stringify({ checks })}\n`);
  fs.writeFileSync(file("log.txt"), "");
  const args = ["--candidate", "c", "--label", "l", "--out", file("r.json"), "--stdout", file("stdout.txt")];
  args.push("--log", file("log.txt"), "--exit-code", String(exitCode), "--install-ms", "1");
  const finalize = spawnSync(process.execPath, [path.join(here, "finalize.mjs"), ...args]);
  assert.equal(finalize.status, 0, String(finalize.stderr));
  const gate = spawnSync(process.execPath, [path.join(here, "gate.mjs"), file("r.json"), ...gateArgs]);
  const { pass } = JSON.parse(fs.readFileSync(file("r.json"), "utf8"));
  fs.rmSync(dir, { recursive: true });
  return { pass, gate: gate.status };
}

test("all checks ok and exit 0 passes", () => {
  assert.deepEqual(runCase({ exitCode: 0 }), { pass: true, gate: 0 });
});

test("a crash after printing an all-ok result fails", () => {
  assert.deepEqual(runCase({ exitCode: 139 }), { pass: false, gate: 1 });
});

test("expected failing checks with exit 1 keep the gate green", () => {
  const result = runCase({ failing: ["vec_load", "vec_knn"], exitCode: 1, gateArgs: EXPECT_VEC });
  assert.deepEqual(result, { pass: false, gate: 0 });
});

test("a crash is not excused by expected failing checks", () => {
  const result = runCase({ failing: ["vec_load", "vec_knn"], exitCode: 139, gateArgs: EXPECT_VEC });
  assert.deepEqual(result, { pass: false, gate: 1 });
});
