import { mkdir, readdir, rename, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { pruneVersions, type PruneDeps } from "../../../src/cli/install/prune-versions.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const HOUR_MS = 60 * 60 * 1000;

describe("pruneVersions", () => {
  const makeDir = useTempDirs();

  async function withDirs(...names: string[]) {
    const layout = installLayout(await makeDir());
    for (const name of names) {
      await mkdir(layout.versionDir(name), { recursive: true });
      await writeFile(join(layout.versionDir(name), "file"), name);
    }
    return layout;
  }
  const age = async (path: string, ms: number): Promise<void> => {
    const then = new Date(Date.now() - ms);
    await utimes(path, then, then);
  };
  const left = async (dir: string): Promise<string[]> => (await readdir(dir)).sort();

  it("keeps the given versions and removes the other versions", async () => {
    const layout = await withDirs("0.1.0", "0.2.0", "0.3.0", "0.4.0-rc.1", "notes");
    await writeFile(join(layout.versionsDir, "9.9.9"), "a file, not a version");
    const result = await pruneVersions(layout, ["0.2.0", "0.3.0"]);
    expect(result.removed.sort()).toEqual(["0.1.0", "0.4.0-rc.1"]);
    expect(result.skipped).toEqual([]);
    expect(await left(layout.versionsDir)).toEqual(["0.2.0", "0.3.0", "9.9.9", "notes"]);
  });

  it("removes a temporary directory only when it is older than an hour", async () => {
    const layout = await withDirs("0.1.0.tmp-old", "0.1.0.tmp-new");
    await age(layout.versionDir("0.1.0.tmp-old"), HOUR_MS + 60_000);
    await age(layout.versionDir("0.1.0.tmp-new"), HOUR_MS - 60_000);
    expect(await pruneVersions(layout, [])).toEqual({ removed: ["0.1.0.tmp-old"], skipped: [] });
    expect(await left(layout.versionsDir)).toEqual(["0.1.0.tmp-new"]);
  });

  it("leaves a version whole when it cannot be moved aside", async () => {
    const layout = await withDirs("0.1.0", "0.2.0");
    const busy: PruneDeps["rename"] = async (from, to) => {
      if (String(from).endsWith("0.1.0")) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      await rename(from, to);
    };
    expect(await pruneVersions(layout, [], { rename: busy })).toEqual({ removed: ["0.2.0"], skipped: ["0.1.0"] });
    expect(await left(layout.versionDir("0.1.0"))).toEqual(["file"]);
  });

  it("reports a version it moved aside but could not delete, under no version name", async () => {
    const layout = await withDirs("0.1.0");
    const rm = (): Promise<void> => Promise.reject(new Error("EBUSY"));
    expect(await pruneVersions(layout, [], { rm })).toEqual({ removed: [], skipped: ["0.1.0"] });
    expect((await left(layout.versionsDir))[0]).toMatch(/^0\.1\.0\.tmp-/);
  });

  it("does nothing before anything is installed", async () => {
    expect(await pruneVersions(installLayout(await makeDir()), [])).toEqual({ removed: [], skipped: [] });
  });
});
