import { mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readCurrent, switchCurrent, type CurrentLinkDeps } from "../../../src/cli/install/current-link.ts";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const posix = process.platform !== "win32";
const codedError = (code: string): Error => Object.assign(new Error(code), { code });

describe("switchCurrent", () => {
  const makeDir = useTempDirs();

  async function installed(...versions: string[]) {
    const layout = installLayout(await makeDir());
    for (const version of versions) {
      await mkdir(layout.versionDir(version), { recursive: true });
      await writeFile(join(layout.versionDir(version), ".complete"), "");
      await writeFile(join(layout.versionDir(version), "who"), version);
    }
    return { layout, home: join(layout.versionsDir, "..") };
  }

  // Real links: a POSIX symlink here, a junction on Windows CI.
  it("creates current, then moves it to another version without touching either", async () => {
    const { layout, home } = await installed("0.1.0", "0.2.0");
    expect(await readCurrent(layout)).toBeNull();
    await switchCurrent(layout, "0.1.0");
    expect(await readCurrent(layout)).toBe("0.1.0");
    await switchCurrent(layout, "0.2.0");
    expect(await readCurrent(layout)).toBe("0.2.0");
    expect(await readFile(join(layout.current, "who"), "utf8")).toBe("0.2.0");
    expect(await readFile(join(layout.versionDir("0.1.0"), "who"), "utf8")).toBe("0.1.0");
    expect((await readdir(home)).sort()).toEqual(["current", "versions"]);
  });

  it("refuses a version that is not complete and leaves current alone", async () => {
    const { layout } = await installed("0.1.0");
    await switchCurrent(layout, "0.1.0");
    await mkdir(layout.versionDir("0.2.0"));
    await expect(switchCurrent(layout, "0.2.0")).rejects.toThrow("0.2.0 is not installed");
    expect(await readCurrent(layout)).toBe("0.1.0");
  });

  it("removes its temporary link when the switch fails", async () => {
    const { layout, home } = await installed("0.1.0");
    const rename = (): Promise<void> => Promise.reject(codedError("ENOSPC"));
    await expect(switchCurrent(layout, "0.1.0", { rename })).rejects.toThrow("ENOSPC");
    expect(await readdir(home)).toEqual(["versions"]);
  });

  /** The Windows calls, recorded: what runs for real there is the first test, on Windows CI. */
  function windows(failures: Partial<Record<"rmdir" | "rename", string[]>> = {}) {
    const calls: unknown[][] = [];
    const step =
      (name: "symlink" | "rename" | "rmdir" | "unlink") =>
      (...args: unknown[]): Promise<void> => {
        calls.push([name, ...args]);
        const code = name === "rmdir" || name === "rename" ? failures[name]?.shift() : undefined;
        return code === undefined ? Promise.resolve() : Promise.reject(codedError(code));
      };
    const deps: Partial<CurrentLinkDeps> = {
      platform: "win32",
      symlink: step("symlink"),
      rename: step("rename"),
      rmdir: step("rmdir"),
      unlink: step("unlink"),
      sleep: () => Promise.resolve(),
    };
    return { calls, deps };
  }

  it("on Windows makes a junction, removes the old one with rmdir, then renames", async () => {
    const { layout } = await installed("0.1.0");
    const { calls, deps } = windows();
    await switchCurrent(layout, "0.1.0", deps);
    const temp = calls[0]?.[2] as string;
    expect(temp.startsWith(`${layout.current}.tmp-`)).toBe(true);
    expect(calls).toEqual([
      ["symlink", layout.versionDir("0.1.0"), temp, "junction"],
      ["rmdir", layout.current],
      ["rename", temp, layout.current],
    ]);
  });

  it("on Windows goes on when there is no old junction, and retries a busy rename", async () => {
    const { layout } = await installed("0.1.0");
    const { calls, deps } = windows({ rmdir: ["ENOENT"], rename: ["EPERM", "EBUSY"] });
    await switchCurrent(layout, "0.1.0", deps);
    expect(calls.map(([name]) => name)).toEqual(["symlink", "rmdir", "rename", "rename", "rename"]);
  });

  it("on Windows stops when current cannot be removed, and removes the temporary junction", async () => {
    const { layout } = await installed("0.1.0");
    const { calls, deps } = windows({ rmdir: ["ENOTEMPTY"] });
    await expect(switchCurrent(layout, "0.1.0", deps)).rejects.toThrow("ENOTEMPTY");
    expect(calls.map(([name]) => name)).toEqual(["symlink", "rmdir", "rmdir"]);
    expect(calls[2]?.[1]).toBe(calls[0]?.[2]);
  });

  it.runIf(posix)("on POSIX replaces the link with one rename, never removing current first", async () => {
    const { layout } = await installed("0.1.0", "0.2.0");
    await switchCurrent(layout, "0.1.0");
    const removed: unknown[] = [];
    const record = (path: unknown): Promise<void> => Promise.resolve(void removed.push(path));
    await switchCurrent(layout, "0.2.0", { rmdir: record, unlink: record });
    expect(removed).toEqual([]);
    expect(await readlink(layout.current)).toBe(layout.versionDir("0.2.0"));
  });
});

describe("readCurrent", () => {
  const makeDir = useTempDirs();

  /** A home with 0.1.0 current, and a second path that leads to the same home. */
  async function aliased() {
    const home = await makeDir();
    const layout = installLayout(home);
    await mkdir(layout.versionDir("0.1.0"), { recursive: true });
    await writeFile(join(layout.versionDir("0.1.0"), ".complete"), "");
    await switchCurrent(layout, "0.1.0");
    const alias = join(await makeDir(), "alias");
    await symlink(home, alias, "junction");
    return { layout, alias: installLayout(alias) };
  }

  it("reads the version when the home is reached by another path", async () => {
    const { alias } = await aliased();
    expect(await readCurrent(alias)).toBe("0.1.0");
  });

  it("reads it even when the version folder was deleted by hand, as by the same path", async () => {
    const { layout, alias } = await aliased();
    await rm(layout.versionDir("0.1.0"), { recursive: true });
    expect(await readCurrent(layout)).toBe("0.1.0");
    expect(await readCurrent(alias)).toBe("0.1.0");
  });

  it("is null when current is a plain directory", async () => {
    const layout = installLayout(await makeDir());
    await mkdir(layout.current);
    expect(await readCurrent(layout)).toBeNull();
  });

  it("is null when current leads somewhere outside versions", async () => {
    const layout = installLayout(await makeDir());
    await symlink(await makeDir(), layout.current, "junction");
    expect(await readCurrent(layout)).toBeNull();
  });
});
