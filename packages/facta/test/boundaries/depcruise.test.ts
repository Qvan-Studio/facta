import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, "fixtures");
const REPO_ROOT = resolve(HERE, "../../../..");
const CONFIG = resolve(REPO_ROOT, ".dependency-cruiser.cjs");
// dependency-cruiser does not export its package.json, so resolve the bin by path. It is a root
// devDependency, so bun links it at the repository root.
const DEPCRUISE_BIN = resolve(REPO_ROOT, "node_modules/dependency-cruiser/bin/dependency-cruiser.mjs");

type Violation = { readonly rule: string; readonly from: string; readonly to: string };

// Runs the real CLI with the repository config from the fixture root, as CI does.
async function cruiseFixture(fixtureName: string): Promise<readonly Violation[]> {
  const args = [DEPCRUISE_BIN, "packages", "--config", CONFIG, "--output-type", "json"];
  let stdout: string;
  try {
    ({ stdout } = await run(process.execPath, args, { cwd: resolve(FIXTURES, fixtureName) }));
  } catch (error) {
    // The CLI exits non-zero when it finds violations; the report is still on stdout.
    const failed = error as { stdout?: string };
    if (!failed.stdout) throw error;
    stdout = failed.stdout;
  }
  const report = JSON.parse(stdout) as {
    summary: { violations: { rule: { name: string }; from: string; to: string }[] };
  };
  return report.summary.violations.map((v) => ({ rule: v.rule.name, from: v.from, to: v.to }));
}

describe("dependency boundaries", () => {
  it("reports no violation for the clean fixture", async () => {
    expect(await cruiseFixture("clean")).toEqual([]);
  });

  // Each fixture must produce exactly this set of violations, one per rule. A core or app file
  // that imports an adapter breaks rule 3 as well as rule 1 or 2, because those folders are not
  // composition roots; both rules fire on purpose.
  it.each([
    ["core-to-adapter", ["adapters-only-from-composition-roots", "core-imports-only-core"]],
    ["core-to-protocol-value", ["core-imports-protocol-types-only"]],
    ["core-to-node-builtin", ["core-imports-only-core"]],
    ["core-to-other-npm", ["core-imports-only-core"]],
    // vitest resolves under node_modules/vitest/dist/, which the dist exclude must not swallow.
    ["core-to-npm-dist", ["core-imports-only-core"]],
    ["core-reduce-to-ports", ["core-reduce-no-ports"]],
    ["app-to-adapter", ["adapters-only-from-composition-roots", "app-imports-only-core"]],
    ["app-to-node-builtin", ["app-imports-only-core"]],
    ["app-to-npm-dist", ["app-imports-only-core"]],
    ["adapter-outside-root", ["adapters-only-from-composition-roots"]],
    ["sqlite-binding-outside-driver", ["sqlite-bindings-only-in-drivers"]],
    ["sqlite-vec-outside-driver", ["sqlite-bindings-only-in-drivers"]],
    ["onnx-runtime-outside-pipeline", ["onnx-runtime-only-in-pipeline"]],
    ["relay-to-facta", ["relay-imports-only-protocol"]],
    ["protocol-to-facta", ["protocol-imports-no-workspace-package"]],
    ["cycle", ["no-circular"]],
    ["unresolvable", ["not-to-unresolvable"]],
  ])("fixture %s reports exactly %j", async (fixture, rules) => {
    const violations = await cruiseFixture(fixture);
    expect(violations.map((v) => v.rule).sort()).toEqual([...rules].sort());
  });
});
