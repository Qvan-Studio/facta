import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, readlink, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { switchCurrent } from "../../../src/cli/install/current-link.ts";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { useWorlds, runStep, type FakeWorld } from "../init-steps/context.ts";
import { programsThere, setUp, uninstall } from "./world.ts";

/* `FACTA_HOME` can point anywhere, so `versions/` and `current` may be another program's. */

const makeWorld = useWorlds();
const ready = async (): Promise<FakeWorld> => setUp(await makeWorld());

/** Every file and link under `dir`, with what it holds or leads to. */
async function snapshot(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const lines = await Promise.all(
    entries.map(async (entry) => {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) return [`${path} -> ${await readlink(path)}`];
      if (entry.isDirectory()) return [`${path}/`, ...(await snapshot(path))];
      return [`${path}: ${await readFile(path, "utf8")}`];
    }),
  );
  return lines.flat().sort();
}

async function put(path: string, text = "mine"): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

const old = async (path: string): Promise<void> => utimes(path, new Date(0), new Date(0));

/** What a version manager such as pyenv keeps: version folders, a link, and temporary names of its own. */
async function pyenvLike(home: string): Promise<void> {
  await put(join(home, "versions", "3.12.1", "bin", "python"));
  await mkdir(join(home, "versions", "3.13.0"), { recursive: true });
  for (const name of ["3.11.0.tmp-mine", "notes.tmp-0123456789ab"]) {
    await put(join(home, "versions", name, "file"));
    await old(join(home, "versions", name));
  }
  await symlink(join(home, "versions", "3.12.1"), join(home, "current"), "junction");
  await symlink(join(home, "versions", "3.13.0"), join(home, "current.tmp-mine"), "junction");
}

describe("a FACTA_HOME that is another program's folder", () => {
  it.each([
    ["uninstall", false],
    ["uninstall --purge", true],
  ])("loses nothing to %s", async (_name, purge) => {
    const world = await makeWorld();
    const { home } = world.ctx.paths;
    await pyenvLike(home);
    const before = await snapshot(home);
    const run = await uninstall(world.ctx, world, purge);
    expect(run.code).toBe(0);
    expect(await snapshot(home)).toEqual(before);
  });

  it("loses no version to the current step of init", async () => {
    const world = await makeWorld();
    const { home } = world.ctx.paths;
    await pyenvLike(home);
    await rm(join(home, "current")); // init takes over `current`; the versions are what is at stake
    const before = await snapshot(join(home, "versions"));
    for (const name of ["home", "version", "current"]) await runStep(name, world.ctx);
    const after = await snapshot(join(home, "versions"));
    expect(after).toEqual(expect.arrayContaining(before));
  });

  it("keeps its folders beside a real install, of which only Facta's goes", async () => {
    const world = await ready();
    const { versionsDir } = installLayout(world.ctx.paths.home);
    await put(join(versionsDir, "3.12.1", "bin", "python"));
    await mkdir(join(versionsDir, "3.13.0"));
    const run = await uninstall(world.ctx, world, true);
    expect(run.code).toBe(0);
    expect((await readdir(versionsDir)).sort()).toEqual(["3.12.1", "3.13.0"]);
    expect(existsSync(join(versionsDir, "3.12.1", "bin", "python"))).toBe(true);
    expect(existsSync(installLayout(world.ctx.paths.home).current)).toBe(false);
  });
});

describe("a damaged install", () => {
  it("goes without its install.json", async () => {
    const world = await ready();
    const layout = installLayout(world.ctx.paths.home);
    await rm(join(layout.versionDir(world.ctx.version), "install.json"));
    expect((await uninstall(world.ctx, world)).code).toBe(0);
    expect(existsSync(layout.versionsDir)).toBe(false);
  });
});

describe("a current that is not Facta's", () => {
  it.each([["a folder outside", "elsewhere"], ["nowhere outside", "gone"]])("stays when it leads to %s", async (_name, to) => {
    const world = await ready();
    const { current } = installLayout(world.ctx.paths.home);
    if (to === "elsewhere") await mkdir(join(world.root, to));
    await rm(current, { recursive: true });
    await symlink(join(world.root, to), current, "junction");
    const run = await uninstall(world.ctx, world, true);
    expect(run.code).toBe(0);
    expect(await readlink(current)).toContain(to);
    expect(existsSync(world.ctx.paths.token)).toBe(false); // it does not hold the purge back
  });

  it("goes when it leads to a version that is no longer there", async () => {
    const world = await ready();
    const layout = installLayout(world.ctx.paths.home);
    await rm(layout.versionDir(world.ctx.version), { recursive: true });
    expect((await uninstall(world.ctx, world)).code).toBe(0);
    await expect(readlink(layout.current)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("versions/ itself", () => {
  it.skipIf(process.platform === "win32")("stays a link when no Facta version is behind it", async () => {
    const world = await makeWorld();
    const { versionsDir } = installLayout(world.ctx.paths.home);
    const elsewhere = join(world.root, "elsewhere");
    await mkdir(join(elsewhere, "3.12.1"), { recursive: true });
    await mkdir(world.ctx.paths.home, { recursive: true });
    await symlink(elsewhere, versionsDir);
    const run = await uninstall(world.ctx, world, true);
    expect(run.code).toBe(0);
    expect(await readlink(versionsDir)).toBe(elsewhere);
  });

  it.skipIf(process.platform === "win32")("stays a link when only a current left over it goes", async () => {
    const world = await makeWorld();
    const layout = installLayout(world.ctx.paths.home);
    const elsewhere = join(world.root, "elsewhere");
    await mkdir(join(elsewhere, "3.12.1"), { recursive: true });
    await mkdir(world.ctx.paths.home, { recursive: true });
    await symlink(elsewhere, layout.versionsDir);
    await symlink(layout.versionDir("0.0.1"), layout.current); // dangling, so it goes
    expect((await uninstall(world.ctx, world)).code).toBe(0);
    await expect(readlink(layout.current)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readlink(layout.versionsDir)).toBe(elsewhere);
  });

  it("stays when it is empty and nothing else is removed", async () => {
    const world = await makeWorld();
    const { versionsDir } = installLayout(world.ctx.paths.home);
    await mkdir(versionsDir, { recursive: true });
    expect((await uninstall(world.ctx, world)).code).toBe(0);
    expect(existsSync(versionsDir)).toBe(true);
  });

  it("goes with the data when it is empty", async () => {
    const world = await ready();
    const { home } = world.ctx.paths;
    const { versionsDir } = installLayout(home);
    await uninstall(world.ctx, world);
    await mkdir(versionsDir);
    await writeFile(world.ctx.paths.db, "made up");
    expect((await uninstall(world.ctx, world, true)).code).toBe(0);
    expect(existsSync(home)).toBe(false);
  });
});

describe("a young leftover", () => {
  it("is kept, and said so", async () => {
    const world = await ready();
    const { versionsDir } = installLayout(world.ctx.paths.home);
    const leftover = join(versionsDir, "0.0.1.tmp-0123456789ab");
    await mkdir(leftover);
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(0);
    expect(existsSync(leftover)).toBe(true);
    expect(run.out).toContain(`Kept ${leftover}`);
    expect(run.out).toContain("delete them by hand");
  });
});

describe("a current left by a killed switch", () => {
  it("goes, and one with another name stays", async () => {
    const world = await ready();
    const layout = installLayout(world.ctx.paths.home);
    const target = layout.versionDir(world.ctx.version);
    const names = ["current.tmp-0123456789ab", "current.tmp-mine"];
    for (const name of names) await symlink(target, join(world.ctx.paths.home, name), "junction");
    await switchCurrent(layout, world.ctx.version);
    expect((await uninstall(world.ctx, world)).code).toBe(0);
    const left = (await readdir(world.ctx.paths.home)).filter((name) => name.startsWith("current"));
    expect(left).toEqual(["current.tmp-mine"]);
    expect(programsThere(world)).toBe(false);
  });
});

describe("a daemon that only daemon.json knows of", () => {
  it("holds the programs back", async () => {
    const world = await ready();
    const info = { pid: process.pid, httpPort: null, protocolVersion: "1.0", daemonVersion: "0.0.9", socketPath: "/made-up.sock" };
    await writeFile(world.ctx.paths.daemonInfo, JSON.stringify({ ...info, startedAt: "2026-12-15T10:00:00.000Z" }));
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/✗ programs .*daemon\.json/);
    expect(programsThere(world)).toBe(true);
  });
});
