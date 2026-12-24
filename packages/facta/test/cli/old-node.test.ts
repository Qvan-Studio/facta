import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../support/temp-dir.ts";

/*
 * The source CLI in a child process where `node:sqlite` does not resolve. Only a real process shows
 * what a static import does: it fails before any check in the importing file can run.
 */

const PRELOAD = new URL("../support/old-node.ts", import.meta.url).href;
const source = (path: string): URL => new URL(`../../src/${path}`, import.meta.url);
const TOO_OLD = "Facta needs Node 24.12.0 or newer; this is 20.19.2.\n";

describe("facta on a Node without node:sqlite", () => {
  const makeDir = useTempDirs();

  async function node(args: readonly string[]) {
    const home = await makeDir();
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      FACTA_HOME: join(home, "facta"),
      NODE_NO_WARNINGS: "1",
    };
    const flags = ["--conditions=facta-source", "--import", PRELOAD];
    return spawnSync(process.execPath, [...flags, ...args], { env, input: "", encoding: "utf8", timeout: 30_000 });
  }

  const load = (path: string) => node(["--input-type=module", "--eval", `await import("${source(path).href}");`]);

  it("has no node:sqlite in the child, so the tests below can fail", async () => {
    const run = await load("adapters/sqlite/index.ts");
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("No such built-in module: node:sqlite");
  });

  it.each(["init", "upgrade"])("says which Node %s needs", async (command) => {
    const run = await node([fileURLToPath(source("cli/main.ts")), command]);
    expect(run.stderr).toBe(TOO_OLD);
    expect(run.stdout).toBe("");
    expect(run.status).toBe(1);
  });

  it("loads the CLI composition root without it", async () => {
    const run = await load("cli/wire.ts");
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });
});
