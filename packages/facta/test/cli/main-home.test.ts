import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.ts";
import { entryIn } from "../../src/home/install-paths.ts";
import { useTempDirs } from "../support/temp-dir.ts";

describe("facta finds the home of its installed copy", () => {
  const makeDir = useTempDirs();
  const argv1 = process.argv[1];
  const factaHome = process.env.FACTA_HOME;

  beforeEach(() => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.argv[1] = argv1 as string;
    if (factaHome === undefined) delete process.env.FACTA_HOME;
    else process.env.FACTA_HOME = factaHome;
  });

  /** Makes `process.argv[1]` the entry of an installed version that records `home`. */
  async function runFromInstalled(home: string): Promise<void> {
    const versionDir = await makeDir();
    await mkdir(join(entryIn(versionDir), ".."), { recursive: true });
    await writeFile(entryIn(versionDir), "");
    await writeFile(
      join(versionDir, "install.json"),
      JSON.stringify({ version: "0.1.0", factaHome: home, nodePath: process.execPath, installedAt: "2026-01-02T03:04:05.000Z", sourceKind: "hoisted" }),
    );
    process.argv[1] = entryIn(versionDir);
  }

  // No command: main() returns after the usage text, having resolved the home first.
  it.each([undefined, ""])("sets FACTA_HOME when it is %j", async (unset) => {
    const home = await makeDir();
    await runFromInstalled(home);
    if (unset === undefined) delete process.env.FACTA_HOME;
    else process.env.FACTA_HOME = unset;
    expect(await main([])).toBe(2);
    expect(process.env.FACTA_HOME).toBe(home);
  });

  it("keeps a FACTA_HOME that is already set", async () => {
    await runFromInstalled(await makeDir());
    process.env.FACTA_HOME = "/somewhere/else";
    await main([]);
    expect(process.env.FACTA_HOME).toBe("/somewhere/else");
  });

  it("leaves it unset outside an installed copy", async () => {
    const entry = join(await makeDir(), "main.js");
    await writeFile(entry, "");
    process.argv[1] = entry;
    delete process.env.FACTA_HOME;
    await main([]);
    expect(process.env.FACTA_HOME).toBeUndefined();
  });
});
