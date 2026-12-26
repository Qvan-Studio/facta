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

  // The protocol package may use the Ed25519 library, and Node built-ins only in testing/ and scripts/.
  it.each(["protocol-noble-ok", "protocol-node-in-testing-and-scripts"])("fixture %s reports no violation", async (fixture) => {
    expect(await cruiseFixture(fixture)).toEqual([]);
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
    // app/snapshot may also use the protocol package, and still no built-in; the rest of app may not.
    ["app-snapshot-to-node-builtin", ["app-snapshot-imports"]],
    ["app-to-protocol", ["app-imports-only-core"]],
    // The fixture is a daemon file, so the daemon-specific rule fires with rule 3.
    ["adapter-outside-root", ["adapters-only-from-composition-roots", "daemon-no-adapters-except-wire"]],
    ["sqlite-binding-outside-driver", ["sqlite-bindings-only-in-drivers"]],
    ["sqlite-vec-outside-driver", ["sqlite-bindings-only-in-drivers"]],
    ["onnx-runtime-outside-pipeline", ["onnx-runtime-only-in-pipeline"]],
    ["relay-to-facta", ["relay-imports-only-protocol"]],
    ["protocol-to-facta", ["protocol-imports-no-workspace-package"]],
    ["protocol-node-outside-testing", ["protocol-node-builtins-only-in-testing-and-scripts"]],
    ["home-to-adapter", ["adapters-only-from-composition-roots", "home-ipc-client-safe"]],
    ["home-to-ipc", ["home-not-ipc"]],
    ["ipc-to-daemon", ["home-ipc-client-safe"]],
    ["ipc-to-other-npm", ["home-ipc-client-safe"]],
    ["home-noble-outside-identity", ["home-ipc-client-safe", "noble-only-in-identity"]],
    ["identity-to-other-npm", ["home-identity-imports"]],
    ["noble-outside-home", ["noble-only-in-identity"]],
    ["crypto-noble-to-home", ["crypto-noble-stays-an-adapter"]],
    ["mcp-to-daemon", ["mcp-allowed-imports"]],
    ["mcp-to-identity", ["mcp-allowed-imports"]],
    ["hook-to-core", ["hook-allowed-imports"]],
    ["hook-to-identity", ["hook-allowed-imports"]],
    ["daemon-to-adapter", ["adapters-only-from-composition-roots", "daemon-no-adapters-except-wire"]],
    ["cli-main-static-command", ["cli-main-dynamic-commands-only"]],
    ["cli-steps-to-daemon", ["cli-install-steps-and-agents-imports"]],
    ["cli-uninstall-steps-to-daemon", ["cli-install-steps-and-agents-imports"]],
    ["cli-install-to-ipc", ["cli-install-steps-and-agents-imports"]],
    ["cli-agents-to-other-npm", ["cli-install-steps-and-agents-imports"]],
    ["cli-service-to-adapter-layer", ["cli-service-imports"]],
    ["cli-helper-to-wire", ["cli-wire-only-from-commands"]],
    ["cli-command-static-wire", ["cli-wire-dynamic-only"]],
    ["cycle", ["no-circular"]],
    // Each layer's own allow-list rejects the import too, where it has one.
    ["core-to-eval", ["core-imports-only-core", "eval-root-is-private"]],
    ["app-to-eval", ["app-imports-only-core", "eval-root-is-private"]],
    ["daemon-to-eval", ["eval-root-is-private"]],
    ["cli-to-eval", ["eval-root-is-private"]],
    ["mcp-to-eval", ["eval-root-is-private", "mcp-allowed-imports"]],
    ["hook-to-eval", ["eval-root-is-private", "hook-allowed-imports"]],
    ["home-to-eval", ["eval-root-is-private", "home-ipc-client-safe"]],
    ["ipc-to-eval", ["eval-root-is-private", "home-ipc-client-safe"]],
    ["facta-to-relay-outside-wire", ["relay-only-from-cli-wire"]],
    ["cli-wire-static-relay", ["relay-dynamic-only"]],
    ["relay-route-to-storage", ["relay-routes-no-storage"]],
    ["relay-storage-to-service", ["relay-storage-no-upper-layers"]],
    ["viewer-web-to-app", ["viewer-web-imports"]],
    ["viewer-web-value-from-api-types", ["viewer-web-api-types-only"]],
    ["viewer-server-to-cli", ["viewer-server-imports"]],
    ["viewer-to-daemon-value", ["viewer-server-daemon-types-only"]],
    ["daemon-to-viewer", ["viewer-only-from-routes-and-wire"]],
    ["e2e-to-core-value", ["e2e-public-surfaces-only"]],
    ["unresolvable", ["not-to-unresolvable"]],
  ])("fixture %s reports exactly %j", async (fixture, rules) => {
    const violations = await cruiseFixture(fixture);
    expect(violations.map((v) => v.rule).sort()).toEqual([...rules].sort());
  });
});
