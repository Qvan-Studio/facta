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

  it("ships the bin, the build output and the README only", async () => {
    const pkg = await manifest();
    expect(pkg.bin).toEqual({ facta: "./bin/facta.js" });
    expect(pkg.files).toEqual(["bin", "dist", "README.md"]);
  });

  // The bin imports dist/, which tests do not build, so this checks its text; running it is a manual and E2E check.
  it("has a node bin that runs main from the build output", async () => {
    const [first, ...rest] = (await readFile(resolve(PACKAGE_DIR, "bin/facta.js"), "utf8")).split(/\r?\n/);
    expect(first).toBe("#!/usr/bin/env node");
    expect(rest.join("\n")).toContain('import { main } from "../dist/cli/main.js";');
    expect(rest.join("\n")).toContain("process.exit(await main(process.argv.slice(2)));");
  });
});
