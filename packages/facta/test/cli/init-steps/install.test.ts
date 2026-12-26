import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isComplete, readInstallJson } from "../../../src/cli/install/copy-version.ts";
import { readCurrent, switchCurrent } from "../../../src/cli/install/current-link.ts";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { nodeIn, packageIn } from "../../../src/home/install-paths.ts";
import { factaPaths } from "../../../src/home/paths.ts";
import { FACTA_VERSION } from "../../../src/ipc/version.ts";
import { runStep, snapshot, step, useWorlds, type FakeWorld } from "./context.ts";

const launcherName = process.platform === "win32" ? "facta.cmd" : "facta";

async function installed(world: FakeWorld) {
  for (const name of ["home", "version", "launchers", "current"]) await runStep(name, world.ctx);
  const layout = installLayout(world.ctx.paths.home);
  return { layout, dir: layout.versionDir(FACTA_VERSION) };
}

describe("the version, launchers and current steps", () => {
  const makeWorld = useWorlds();

  it("install the running package and are then present", async () => {
    const world = await makeWorld();
    const { layout, dir } = await installed(world);
    expect(await isComplete(dir)).toBe(true);
    expect(await readCurrent(layout)).toBe(FACTA_VERSION);
    expect(await readdir(join(dir, "bin"))).toEqual([launcherName]);
    expect(await readInstallJson(dir)).toMatchObject({ factaHome: world.ctx.paths.home, nodePath: world.ctx.nodePath });
    const before = await snapshot(world.root);
    for (const name of ["version", "launchers", "current"]) expect((await step(name).plan(world.ctx)).state).toBe("present");
    expect(await snapshot(world.root)).toEqual(before);
  });

  it("writes and keeps a Windows launcher that runs its own Node", async () => {
    const world = await makeWorld();
    const layout = installLayout(world.ctx.paths.home);
    const from = join(world.root, "node-binary");
    await writeFile(from, "made-up binary");
    const ctx = { ...world.ctx, platform: "win32" as const, nodePath: nodeIn(layout.current, "win32"), nodeCopyFrom: from };
    for (const name of ["home", "version"]) await runStep(name, ctx);
    const launcher = await readFile(join(layout.versionDir(FACTA_VERSION), "bin", "facta.cmd"), "utf8");
    expect(launcher).toContain('"%~dp0node.exe" ');
    expect((await step("launchers").plan(ctx)).state).toBe("present");
  });

  it("launchers follows a moved Node", async () => {
    const world = await makeWorld();
    const { dir } = await installed(world);
    const installedAt = (await readInstallJson(dir))?.installedAt;
    const ctx = { ...world.ctx, nodePath: join(world.root, "other", "node") };
    expect((await runStep("launchers", ctx)).state).toBe("change");
    expect(await readFile(join(dir, "bin", launcherName), "utf8")).toContain(ctx.nodePath);
    expect(await readInstallJson(dir)).toMatchObject({ nodePath: ctx.nodePath, installedAt });
    expect((await step("launchers").plan(ctx)).state).toBe("present");
  });

  it("launchers repairs a launcher someone changed", async () => {
    const world = await makeWorld();
    const { dir } = await installed(world);
    await writeFile(join(dir, "bin", launcherName), "edited");
    expect((await runStep("launchers", world.ctx)).state).toBe("change");
    expect((await step("launchers").plan(world.ctx)).state).toBe("present");
  });

  it("current keeps the new and the previous version and removes older ones and old leftovers", async () => {
    const world = await makeWorld();
    const { layout, dir } = await installed(world);
    for (const version of ["0.0.1", "0.0.2"]) {
      await mkdir(layout.versionDir(version), { recursive: true });
      await writeFile(join(layout.versionDir(version), ".complete"), "");
      await mkdir(packageIn(layout.versionDir(version)), { recursive: true });
    }
    const leftover = `${dir}.tmp-0123456789ab`;
    await mkdir(leftover);
    await utimes(leftover, new Date(0), new Date(0));
    await switchCurrent(layout, "0.0.2");
    expect((await runStep("current", world.ctx)).state).toBe("change");
    expect((await readdir(layout.versionsDir)).sort()).toEqual(["0.0.2", FACTA_VERSION]);
    expect(existsSync(leftover)).toBe(false);
  });

  it("current keeps the previous version when the home is reached by another path", async () => {
    const world = await makeWorld();
    const { layout } = await installed(world);
    for (const version of ["0.0.1", "0.0.2"]) {
      await mkdir(layout.versionDir(version), { recursive: true });
      await writeFile(join(layout.versionDir(version), ".complete"), "");
      await mkdir(packageIn(layout.versionDir(version)), { recursive: true });
    }
    await switchCurrent(layout, "0.0.2");
    const alias = join(world.root, "alias");
    await symlink(world.userHome, alias, "junction");
    const ctx = { ...world.ctx, paths: factaPaths({ ...world.ctx.env, FACTA_HOME: join(alias, "fh") }) };
    expect(await runStep("current", ctx)).toMatchObject({ state: "change", detail: `point current at ${FACTA_VERSION} (now 0.0.2)` });
    expect((await readdir(layout.versionsDir)).sort()).toEqual(["0.0.2", FACTA_VERSION]);
  });
});
