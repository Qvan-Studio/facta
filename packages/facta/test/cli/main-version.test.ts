import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli/main.ts";
import { entryIn } from "../../src/home/install-paths.ts";
import { FACTA_VERSION } from "../../src/ipc/version.ts";
import { useTempDirs } from "../support/temp-dir.ts";

describe("facta --version", () => {
  const makeDir = useTempDirs();
  const argv1 = process.argv[1];
  const factaHome = process.env.FACTA_HOME;
  let out: string[];
  let err: string[];

  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => out.push(String(chunk)) > 0);
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => err.push(String(chunk)) > 0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.argv[1] = argv1 as string;
    if (factaHome === undefined) delete process.env.FACTA_HOME;
    else process.env.FACTA_HOME = factaHome;
  });

  it("prints the version on stdout, and nothing else", async () => {
    expect(await main(["--version"])).toBe(0);
    expect(out.join("")).toBe(`${FACTA_VERSION}\n`);
    expect(err).toEqual([]);
  });

  // An installed copy records its home; adopting it sets FACTA_HOME, so it staying unset shows the home was not read.
  it("does not look for the home of its installed copy", async () => {
    const versionDir = await makeDir();
    await mkdir(join(entryIn(versionDir), ".."), { recursive: true });
    await writeFile(entryIn(versionDir), "");
    await writeFile(
      join(versionDir, "install.json"),
      JSON.stringify({ version: FACTA_VERSION, factaHome: await makeDir(), nodePath: process.execPath, installedAt: "2026-01-02T03:04:05.000Z", sourceKind: "hoisted" }),
    );
    process.argv[1] = entryIn(versionDir);
    delete process.env.FACTA_HOME;
    expect(await main(["--version"])).toBe(0);
    expect(process.env.FACTA_HOME).toBeUndefined();
  });

  it.each([["-v"], ["nope", "--version"]])("is only the first argument --version, not %j", async (...argv) => {
    expect(await main(argv)).toBe(2);
    expect(out).toEqual([]);
    expect(err.join("")).toContain("facta --version");
  });
});
