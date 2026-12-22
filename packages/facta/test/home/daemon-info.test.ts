import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { DaemonInfoSchema, readDaemonInfo, removeDaemonInfo, writeDaemonInfo, type DaemonInfo } from "../../src/home/daemon-info.ts";
import { factaPaths } from "../../src/home/paths.ts";
import { useTempDirs } from "../support/temp-dir.ts";

const INFO: DaemonInfo = {
  pid: 4242,
  httpPort: null,
  protocolVersion: "1.0",
  daemonVersion: "0.1.0",
  socketPath: "/home/dev/.facta/daemon.sock",
  startedAt: "2026-12-15T10:00:00.000Z",
};

describe("daemon info", () => {
  const makeDir = useTempDirs();
  const pathsIn = async () => factaPaths({ FACTA_HOME: await makeDir() });

  it("round trips through the file", async () => {
    const paths = await pathsIn();
    await writeDaemonInfo(paths, INFO);
    expect(await readDaemonInfo(paths)).toEqual(INFO);
    expect(JSON.parse(await readFile(paths.daemonInfo, "utf8"))).toEqual(INFO);
  });

  it("writes atomically with mode 0600 and no temp leftovers", async () => {
    const paths = await pathsIn();
    await writeDaemonInfo(paths, INFO);
    await writeDaemonInfo(paths, { ...INFO, httpPort: 8123 });
    expect((await readDaemonInfo(paths))?.httpPort).toBe(8123);
    if (process.platform !== "win32") expect((await stat(paths.daemonInfo)).mode & 0o777).toBe(0o600);
    expect(await readdir(paths.home)).toEqual(["daemon.json"]);
  });

  it("returns null when missing or unusable", async () => {
    const paths = await pathsIn();
    expect(await readDaemonInfo(paths)).toBeNull();
    await writeFile(paths.daemonInfo, "{not json");
    expect(await readDaemonInfo(paths)).toBeNull();
    await writeFile(paths.daemonInfo, JSON.stringify({ pid: "x" }));
    expect(await readDaemonInfo(paths)).toBeNull();
  });

  it("removes the file and tolerates a missing one", async () => {
    const paths = await pathsIn();
    await writeDaemonInfo(paths, INFO);
    await removeDaemonInfo(paths);
    expect(await readDaemonInfo(paths)).toBeNull();
    await expect(removeDaemonInfo(paths)).resolves.toBeUndefined();
  });

  it("validates ports and keeps fields a newer daemon adds", () => {
    expect(DaemonInfoSchema.safeParse({ ...INFO, httpPort: 70000 }).success).toBe(false);
    expect(DaemonInfoSchema.parse({ ...INFO, extra: 1 })).toMatchObject({ extra: 1 });
  });
});
