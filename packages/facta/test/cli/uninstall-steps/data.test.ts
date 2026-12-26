import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { InitContext } from "../../../src/cli/init-steps/index.ts";
import { factaPaths } from "../../../src/home/paths.ts";
import { describe, expect, it } from "vitest";
import { useWorlds, type FakeWorld } from "../init-steps/context.ts";
import { setUp, uninstall } from "./world.ts";

/* What `--purge` deletes under the home, and what it never touches. */

const makeWorld = useWorlds();
const ready = async (): Promise<FakeWorld> => setUp(await makeWorld());

/** A made-up file for every name Facta creates. */
async function fill(home: string): Promise<void> {
  const files = [
    "facta.db", "facta.db-wal", "facta.db-shm", "facta.db-journal", "daemon.lock", "daemon.spawn.lock",
    "config.json.tmp-0123456789ab", "daemon.json.tmp-0123456789ab", "daemon.sock",
    "keys/device.lock", "keys/device.json.tmp-0123456789ab", "logs/daemon.log", "logs/daemon.log.1",
    "models/made-up/model.onnx", "models/.download.lock", "service/facta-task.xml",
  ];
  for (const file of files) {
    await mkdir(join(home, file, ".."), { recursive: true });
    await writeFile(join(home, file), "made up");
  }
}

describe("--purge", () => {
  it("leaves no home behind", async () => {
    const world = await ready();
    const { home } = world.ctx.paths;
    await fill(home);
    const run = await uninstall(world.ctx, world, true);
    expect(run.code).toBe(0);
    expect(existsSync(home)).toBe(false);
  });

  it("keeps the relay's data and a stranger's files, and says so", async () => {
    const world = await ready();
    const { home } = world.ctx.paths;
    const strangers = ["relay/group.db", "notes.txt", "config.json.tmp-mine", "service/mine.txt"];
    await fill(home);
    for (const file of strangers) {
      await mkdir(join(home, file, ".."), { recursive: true });
      await writeFile(join(home, file), "keep me");
    }
    const run = await uninstall(world.ctx, world, true);
    expect(run.code).toBe(0);
    for (const file of strangers) expect(await readFile(join(home, file), "utf8")).toBe("keep me");
    expect((await readdir(home)).sort()).toEqual(["config.json.tmp-mine", "notes.txt", "relay", "service"]);
    expect(run.out).toContain("relay/");
    expect(run.out).toContain("notes.txt");
    const again = await uninstall(world.ctx, world, true);
    expect(again.code).toBe(0);
    expect(again.out).not.toMatch(/^→ /m);
  });

  it.skipIf(process.platform === "win32")("removes a link as a link and never follows one", async () => {
    const world = await ready();
    const { home } = world.ctx.paths;
    const outside = join(world.root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "precious"), "keep me");
    await mkdir(join(home, "logs"), { recursive: true });
    await symlink(outside, join(home, "logs", "inside-a-folder"));
    await symlink(outside, join(home, "models"));
    await symlink(join(outside, "precious"), join(home, "facta.db"));
    const run = await uninstall(world.ctx, world, true);
    expect(run.code).toBe(0);
    expect(await readFile(join(outside, "precious"), "utf8")).toBe("keep me");
    expect(existsSync(home)).toBe(false);
    // What the user moved elsewhere is still there, and they are told.
    expect(run.out).toContain("models was a link");
    expect(run.out).toContain("facta.db was a link");
    await expect(lstat(home)).rejects.toThrow();
  });

  it("goes on after a name it cannot delete, and fails", async () => {
    const world = await ready();
    const { paths } = world.ctx;
    await mkdir(join(paths.db, "a-folder-where-a-file-belongs"), { recursive: true });
    const run = await uninstall(world.ctx, world, true);
    expect(run.code).toBe(1);
    expect(run.out).toContain("facta.db");
    expect(existsSync(paths.token)).toBe(false);
  });
});

/** `FACTA_HOME` set to something that is not Facta's alone. */
const at = ({ ctx }: FakeWorld, home: string): InitContext => ({ ...ctx, paths: factaPaths({ FACTA_HOME: home }) });

/** What a person may keep under these names, and what would make the folder pass for a Facta home. */
async function keep(dir: string, files: readonly string[]): Promise<void> {
  for (const file of files) {
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), "keep me");
  }
}

const THEIRS = ["logs/app.log", "models/theirs.bin", "config.json", "token"];

async function expectKept(dir: string, files: readonly string[]): Promise<void> {
  for (const file of files) expect(await readFile(join(dir, file), "utf8"), file).toBe("keep me");
}

describe("--purge, with a FACTA_HOME that is not Facta's", () => {
  it("deletes nothing in a folder without a database or a device key, and says why", async () => {
    const world = await makeWorld();
    const dir = join(world.root, "project");
    await keep(dir, THEIRS);
    const run = await uninstall(at(world, dir), world, true);
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/✗ data .*facta\.db/);
    await expectKept(dir, THEIRS);
  });

  it.each(["facta.db", "keys/device.json"])("takes a folder that holds %s for a Facta home", async (marker) => {
    const world = await makeWorld();
    const dir = join(world.root, "project");
    await keep(dir, [...THEIRS, marker]);
    expect((await uninstall(at(world, dir), world, true)).code).toBe(0);
    expect(existsSync(dir)).toBe(false);
  });

  const MARKED = [...THEIRS, "facta.db", "keys/device.json"];

  it.each([
    ["the user's home folder", (world: FakeWorld) => world.userHome],
    ["a folder above it", (world: FakeWorld) => world.root],
  ])("deletes nothing when it is %s", async (_name, dirOf) => {
    const world = await makeWorld();
    const dir = dirOf(world);
    await keep(dir, MARKED);
    const run = await uninstall(at(world, dir), world, true);
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/✗ data .*your home folder/);
    await expectKept(dir, MARKED);
  });

  it.skipIf(process.platform === "win32")("sees the user's home folder through a link", async () => {
    const world = await makeWorld();
    const link = join(world.root, "also-home");
    await symlink(world.userHome, link);
    await keep(world.userHome, MARKED);
    const run = await uninstall(at(world, link), world, true);
    expect(run.code).toBe(1);
    await expectKept(world.userHome, MARKED);
  });

  it("finds nothing to delete where no listed name is, the user's home included", async () => {
    const world = await makeWorld();
    const run = await uninstall(at(world, world.userHome), world, true);
    expect(run.code).toBe(0);
    expect(run.out).toContain("nothing to delete");
  });
});

describe("a purge that is cut short", () => {
  it("keeps the database and the device key, so that it can be run again", async () => {
    const world = await ready();
    const { paths } = world.ctx;
    await writeFile(paths.db, "made up");
    await mkdir(join(paths.daemonInfo, "a-folder-where-a-file-belongs"), { recursive: true });
    const run = await uninstall(world.ctx, world, true);
    expect(run.code).toBe(1);
    expect(existsSync(paths.db)).toBe(true);
    expect(existsSync(paths.deviceKeys)).toBe(true);
    expect(existsSync(paths.token)).toBe(false);
    await rm(paths.daemonInfo, { recursive: true });
    expect((await uninstall(world.ctx, world, true)).code).toBe(0);
    expect(existsSync(paths.db)).toBe(false);
    expect(existsSync(paths.keysDir)).toBe(false);
  });
});
