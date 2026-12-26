import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
