import { mkdir, readdir, rename, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { pruneVersions, type PruneDeps } from "../../../src/cli/install/prune-versions.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const HOUR_MS = 60 * 60 * 1000;
const OLD_TEMP = "0.1.0.tmp-0123456789ab";
const NEW_TEMP = "0.1.0.tmp-ba9876543210";

/** What `facta init` writes in a version directory. */
const installed = (factaHome: string, version: string) => ({
  version,
  factaHome,
  nodePath: "/made-up/node",
  installedAt: "2026-12-15T10:00:00.000Z",
  sourceKind: "nested",
});

describe("pruneVersions", () => {
  const makeDir = useTempDirs();

  async function withDirs(...names: string[]) {
    const layout = installLayout(await makeDir());
    for (const name of names) {
      await mkdir(layout.versionDir(name), { recursive: true });
      await writeFile(join(layout.versionDir(name), "file"), name);
      await writeFile(join(layout.versionDir(name), "install.json"), JSON.stringify(installed(dirname(layout.current), name)));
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
    const layout = await withDirs(OLD_TEMP, NEW_TEMP);
    await age(layout.versionDir(OLD_TEMP), HOUR_MS + 60_000);
    await age(layout.versionDir(NEW_TEMP), HOUR_MS - 60_000);
    expect(await pruneVersions(layout, [])).toEqual({ removed: [OLD_TEMP], skipped: [], recent: [NEW_TEMP] });
    expect(await left(layout.versionsDir)).toEqual([NEW_TEMP]);
  });

  it("leaves a version whole when it cannot be moved aside", async () => {
    const layout = await withDirs("0.1.0", "0.2.0");
    const busy: PruneDeps["rename"] = async (from, to) => {
      if (String(from).endsWith("0.1.0")) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      await rename(from, to);
    };
    expect(await pruneVersions(layout, [], { rename: busy })).toEqual({ removed: ["0.2.0"], skipped: ["0.1.0"], recent: [] });
    expect(await left(layout.versionDir("0.1.0"))).toEqual(["file", "install.json"]);
  });

  it("reports a version it moved aside but could not delete, under no version name", async () => {
    const layout = await withDirs("0.1.0");
    const rm = (): Promise<void> => Promise.reject(new Error("EBUSY"));
    const result = await pruneVersions(layout, [], { rm });
    const [there] = await left(layout.versionsDir);
    expect(there).toMatch(/^0\.1\.0\.tmp-[0-9a-f]{12}$/);
    // The name of the folder that is really there: the user is told to delete it.
    expect(result).toEqual({ removed: [], skipped: [there], recent: [] });
  });

  it("does nothing before anything is installed", async () => {
    expect(await pruneVersions(installLayout(await makeDir()), [])).toEqual({ removed: [], skipped: [], recent: [] });
  });

  it("leaves a version folder that is not Facta's", async () => {
    const layout = await withDirs("0.1.0");
    await mkdir(layout.versionDir("3.12.1"));
    await writeFile(layout.versionDir("3.13.0"), "a file");
    await mkdir(layout.versionDir("3.14.0"));
    await writeFile(join(layout.versionDir("3.14.0"), "install.json"), '{"made":"up"}');
    expect((await pruneVersions(layout, [])).removed).toEqual(["0.1.0"]);
    expect(await left(layout.versionsDir)).toEqual(["3.12.1", "3.13.0", "3.14.0"]);
  });

  it("knows a damaged install by its package folder", async () => {
    const layout = installLayout(await makeDir());
    await mkdir(join(layout.versionDir("0.1.0"), "node_modules", "@qvan-studio", "facta"), { recursive: true });
    expect((await pruneVersions(layout, [])).removed).toEqual(["0.1.0"]);
  });

  it("takes only the names Facta gives for a leftover", async () => {
    const names = ["0.1.0.tmp-mine", "0.1.0.tmp-0123456789ab-2", "0.1.0.tmp-0123456789a", "notes.tmp-0123456789ab"];
    const layout = installLayout(await makeDir());
    for (const name of names) {
      await mkdir(layout.versionDir(name), { recursive: true });
      await age(layout.versionDir(name), 2 * HOUR_MS);
    }
    expect((await pruneVersions(layout, [])).removed).toEqual([]);
    expect(await left(layout.versionsDir)).toEqual([...names].sort());
  });
});
