import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { FACTA_VERSION } from "../../src/ipc/version.ts";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const manifest = async (): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(resolve(PACKAGE_DIR, "package.json"), "utf8")) as Record<string, unknown>;

describe("the published package", () => {
  it("has the version the running code reports", async () => {
    expect((await manifest()).version).toBe(FACTA_VERSION);
  });

  it("ships the bin, the build output, the README and the license only", async () => {
    const pkg = await manifest();
    expect(pkg.bin).toEqual({ facta: "./bin/facta.js" });
    expect(pkg.files).toEqual(["bin", "dist", "README.md", "LICENSE"]);
  });

  // The bin imports dist/, which tests do not build, so this checks its text; running it is a manual and E2E check.
  it("has a node bin that runs the bundle for a hook and main for everything else", async () => {
    const [first, ...rest] = (await readFile(resolve(PACKAGE_DIR, "bin/facta.js"), "utf8")).split(/\r?\n/);
    const text = rest.join("\n");
    expect(first).toBe("#!/usr/bin/env node");
    expect(text).not.toMatch(/^import /m); // nothing loads before the command is known
    expect(text).toContain('if (command === "hook") {');
    expect(text).toContain('await import("../dist/hook-bundle.js")');
    expect(text).toContain("process.exit(await main(rest));");
    expect(text).toContain('await import("../dist/cli/main.js")');
    expect(text).toContain("process.exit(await main(process.argv.slice(2)));");
  });
});
