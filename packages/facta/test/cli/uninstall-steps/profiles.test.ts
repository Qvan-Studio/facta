import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { InitContext } from "../../../src/cli/init-steps/index.ts";
import { useWorlds, type FakeWorld } from "../init-steps/context.ts";
import { programsThere, settingsOf, setUp, uninstall } from "./world.ts";

/*
 * Claude Code profiles other than the one `CLAUDE_CONFIG_DIR` names. A hook left in one of them
 * would fail on every prompt once its program is gone. The user's home here is a temporary folder.
 */

const makeWorld = useWorlds();
const NPX = "npx --ignore-scripts @qvan-studio/facta uninstall";
const windows = process.platform === "win32";

/** A profile holding what `init` wrote into the default one. */
async function profile(world: FakeWorld, name: string, content?: string): Promise<{ dir: string; settings: string }> {
  const dir = join(world.userHome, name);
  await mkdir(dir, { recursive: true });
  const settings = join(dir, "settings.json");
  await writeFile(settings, content ?? (await readFile(settingsOf(world), "utf8")));
  return { dir, settings };
}

const naming = ({ ctx }: FakeWorld, dir: string): InitContext => ({ ...ctx, env: { ...ctx.env, CLAUDE_CONFIG_DIR: dir } });

// The default home, so the commands name no `FACTA_HOME`; printed.test.ts covers a custom one.
const ready = async (): Promise<FakeWorld> => setUp(await makeWorld({ factaHome: "" }));

describe("a hook of this home in another profile", () => {
  it("keeps the programs, names the file and says how to clean it", async () => {
    const world = await ready();
    const work = await profile(world, ".claude-work");
    const before = await readFile(work.settings, "utf8");
    const run = await uninstall(world.ctx, world, true);
    expect(run.code).toBe(1);
    expect(run.out).toContain(windows ? `$env:CLAUDE_CONFIG_DIR='${work.dir}'; ${NPX}` : `CLAUDE_CONFIG_DIR=${work.dir} ${NPX}`);
    expect(run.out).toMatch(new RegExp(`✗ programs .*the hooks in ${work.settings.replaceAll("\\", "\\\\")}`));
    expect(programsThere(world)).toBe(true);
    expect(existsSync(world.ctx.paths.deviceKeys)).toBe(true);
    // Only read: the named profile alone is changed.
    expect(await readFile(work.settings, "utf8")).toBe(before);
    expect(await readFile(settingsOf(world), "utf8")).not.toContain("facta.js");
  });

  it("is gone after the run that the note asks for, which then removes the programs", async () => {
    const world = await ready();
    const work = await profile(world, ".claude-work");
    await uninstall(world.ctx, world);
    const run = await uninstall(naming(world, work.dir), world);
    expect(run.code).toBe(0);
    expect(programsThere(world)).toBe(false);
  });

  it("is found in the default profile, whose command unsets the variable", async () => {
    const world = await ready();
    const work = await profile(world, ".claude-work");
    const run = await uninstall(naming(world, work.dir), world);
    expect(run.code).toBe(1);
    expect(run.out).toContain(windows ? `$env:CLAUDE_CONFIG_DIR=$null; ${NPX}` : `env -u CLAUDE_CONFIG_DIR ${NPX}`);
    expect(programsThere(world)).toBe(true);
  });

  it("gets the PowerShell form on Windows", async () => {
    const world = await ready();
    const work = await profile(world, ".claude-o'work");
    const run = await uninstall({ ...world.ctx, platform: "win32" }, world);
    expect(run.out).toContain(`$env:CLAUDE_CONFIG_DIR='${work.dir.replaceAll("'", "''")}'; ${NPX}`);
    const named = await uninstall({ ...naming(world, work.dir), platform: "win32" }, world);
    expect(named.code).toBe(0);
  });
});

describe("other profiles without a hook of this home", () => {
  const OTHER = "/made-up/other/current/node_modules/@qvan-studio/facta/bin/facta.js";
  const theirs = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node", args: [OTHER, "hook"] }] }] } });

  it("do not hold the programs back", async () => {
    const world = await ready();
    await profile(world, ".claude-theirs", theirs);
    await mkdir(join(world.userHome, ".claude-empty"));
    await writeFile(join(world.userHome, ".claude-a-file"), "not a folder");
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(0);
    expect(programsThere(world)).toBe(false);
    expect(run.out).not.toContain("Could not read");
  });

  it("include one that cannot be parsed, with a note", async () => {
    const world = await ready();
    const broken = await profile(world, ".claude-broken", "{ not json");
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(0);
    expect(run.out).toContain(`Could not read ${broken.settings}`);
    expect(programsThere(world)).toBe(false);
    expect(await readFile(broken.settings, "utf8")).toBe("{ not json");
  });

  it.skipIf(process.platform === "win32")("include another name of the named profile", async () => {
    const world = await ready();
    await symlink(join(world.userHome, ".claude"), join(world.userHome, ".claude-also"));
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(0);
    expect(run.out).not.toContain(".claude-also");
    expect(programsThere(world)).toBe(false);
  });
});
