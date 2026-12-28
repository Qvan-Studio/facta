import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { InitContext } from "../../../src/cli/init-steps/index.ts";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { npxForHome } from "../../../src/cli/npx-for-home.ts";
import { ServiceError } from "../../../src/cli/service/index.ts";
import { runUninstall } from "../../../src/cli/commands/uninstall.ts";
import { factaPaths } from "../../../src/home/paths.ts";
import { runStep, useWorlds, type FakeWorld } from "../init-steps/context.ts";
import { programsThere, settingsOf, setUp, uninstall } from "./world.ts";

/*
 * The commands `uninstall` prints, pasted: a new `npx` copy knows only the variables of the line,
 * so the run that follows is built from those alone and never from the first run's paths.
 */

const makeWorld = useWorlds();
const NPX = "npx --ignore-scripts @qvan-studio/facta";
const UNSET = "(unset)";

/** `line` as `sh` runs it, with an `npx` that only says what it was given. */
async function paste(world: FakeWorld, line: string) {
  const bin = join(world.root, "fake-npx");
  await mkdir(bin, { recursive: true });
  const npx = join(bin, "npx");
  await writeFile(npx, `#!/bin/sh\nprintf '%s\\n' "\${FACTA_HOME-${UNSET}}" "\${CLAUDE_CONFIG_DIR-${UNSET}}" "$*"\n`);
  await chmod(npx, 0o755);
  // Another profile is named in this shell, so that `env -u` has something to unset.
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: world.userHome, CLAUDE_CONFIG_DIR: "/made-up/shell-profile" };
  const { stdout } = await promisify(execFile)("/bin/sh", ["-c", line], { env });
  const [factaHome, configDir, args] = stdout.split("\n") as [string, string, string];
  return { factaHome, configDir, args };
}

/** The context of the run that `line` starts. */
async function pasted(world: FakeWorld, line: string): Promise<{ ctx: InitContext; purge: boolean }> {
  const { factaHome, configDir, args } = await paste(world, line);
  const { FACTA_HOME: _first, CLAUDE_CONFIG_DIR: _named, ...base } = world.ctx.env;
  const env = {
    ...base,
    ...(factaHome === UNSET ? {} : { FACTA_HOME: factaHome }),
    ...(configDir === UNSET || configDir === "/made-up/shell-profile" ? {} : { CLAUDE_CONFIG_DIR: configDir }),
  };
  const paths = factaPaths(env);
  const ctx = { ...world.ctx, env, paths, factaEntry: installLayout(paths.home).entry };
  return { ctx, purge: args.endsWith("--purge") };
}

const after = (out: string, label: string): string => {
  const line = out.split("\n").find((candidate) => candidate.includes(label));
  expect(line, out).toBeDefined();
  return (line as string).slice((line as string).indexOf(label) + label.length);
};

/** `uninstall --yes` as the command does it, with its last lines. */
async function command(ctx: InitContext): Promise<string> {
  const out: string[] = [];
  await runUninstall(["--yes"], {
    platform: ctx.platform,
    arch: ctx.arch,
    isTTY: false,
    out: (line) => out.push(line),
    err: (line) => out.push(line),
    ask: () => Promise.resolve(null),
    createContext: ({ print }) => Promise.resolve({ ...ctx, print, syncDevice: () => ({ kind: "none" }) }),
  });
  return out.join("\n");
}

const ready = async (factaHome?: string): Promise<FakeWorld> =>
  setUp(await makeWorld(factaHome === undefined ? {} : { factaHome }));

async function profile(world: FakeWorld, name: string): Promise<string> {
  const dir = join(world.userHome, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "settings.json"), await readFile(settingsOf(world), "utf8"));
  return dir;
}

describe.skipIf(process.platform === "win32")("a pasted command reaches the same home", () => {
  it.each(["fh", "my facta's home"])("for --purge, with the home %j", async (name) => {
    const world = await ready(name);
    const next = await pasted(world, after(await command(world.ctx), "To delete them too: "));
    expect(next.purge).toBe(true);
    expect(next.ctx.paths.home).toBe(world.ctx.paths.home);
    expect((await uninstall(next.ctx, world, true)).code).toBe(0);
    expect(existsSync(world.ctx.paths.deviceKeys)).toBe(false);
  });

  it("for init", async () => {
    const world = await ready("fh");
    const line = (await command(world.ctx)).split("\n").find((one) => one.includes(" brings Facta back")) as string;
    const next = await pasted(world, line.slice(0, line.indexOf(" brings Facta back")));
    expect(next.ctx.paths.home).toBe(world.ctx.paths.home);
  });

  it.each(["claude-code notes", "programs"])("for another profile, from the %s", async (from) => {
    const world = await ready("my facta's home");
    await profile(world, ".claude-work's");
    // A settings file that cannot be read fails the claude-code step, which then prints no notes.
    if (from === "programs") await writeFile(settingsOf(world), "{ not json");
    const first = await uninstall(world.ctx, world);
    const label = from === "programs" ? `To clean ${join(world.userHome, ".claude-work's", "settings.json")}: ` : "To clean it: ";
    if (from === "programs") expect(first.out).not.toContain("To clean it: ");
    const next = await pasted(world, after(first.out, label));
    expect(next.ctx.paths.home).toBe(world.ctx.paths.home);
    if (from === "programs") await writeFile(settingsOf(world), "{}");
    expect((await uninstall(next.ctx, world)).code).toBe(0);
    expect(programsThere({ ...world, ctx: next.ctx })).toBe(false);
  });

  it("for the default profile, whose command unsets the variable", async () => {
    const world = await ready("fh");
    const work = await profile(world, ".claude-work");
    const named = { ...world.ctx, env: { ...world.ctx.env, CLAUDE_CONFIG_DIR: work } };
    const first = await uninstall(named, world);
    const next = await pasted(world, after(first.out, "To clean it: "));
    expect(next.ctx.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect((await uninstall(next.ctx, world)).code).toBe(0);
    expect(programsThere(world)).toBe(false);
  });

  it("to run again after the service could not be removed", async () => {
    const world = await ready("my facta's home");
    world.fake.service.uninstallError = new ServiceError("made-up refusal");
    const run = await uninstall(world.ctx, world);
    const next = await pasted(world, after(run.out, "Then run: "));
    expect(next.ctx.paths.home).toBe(world.ctx.paths.home);
    world.fake.service.uninstallError = null;
    expect((await uninstall(next.ctx, world)).code).toBe(0);
  });

  it("to run again after the daemon or a service did not stop", async () => {
    const world = await ready("fh");
    const info = { pid: process.pid, httpPort: null, protocolVersion: "1.0", daemonVersion: "0.0.9", socketPath: "/made-up.sock" };
    await writeFile(world.ctx.paths.daemonInfo, JSON.stringify({ ...info, startedAt: "2026-12-15T10:00:00.000Z" }));
    const run = await uninstall(world.ctx, world, true);
    for (const label of ["Then run: ", "then run this again: ", "then run: "]) {
      const next = await pasted(world, after(run.out, label));
      expect(next.ctx.paths.home, label).toBe(world.ctx.paths.home);
    }
  });
});

describe("a pasted command with the default home", () => {
  it("names no home", async () => {
    const world = await ready("");
    expect(world.ctx.paths.home).toBe(join(world.userHome, ".facta"));
    const out = await command(world.ctx);
    expect(out).toContain(`\n${NPX} init brings Facta back with them.\nTo delete them too: ${NPX} uninstall --purge`);
    expect(out).not.toContain("FACTA_HOME");
  });

  it("names no home for the service that init leaves in place", async () => {
    const world = await ready("");
    await runStep("service", { ...world.ctx, installService: true });
    const state = await runStep("service", { ...world.ctx, noService: true });
    expect(state).toMatchObject({ manual: expect.stringContaining(`To remove Facta: ${NPX} uninstall`) });
  });
});

describe("the line init prints for a service it leaves", () => {
  it("names a custom home", async () => {
    const world = await ready("fh");
    await runStep("service", { ...world.ctx, installService: true });
    const state = await runStep("service", { ...world.ctx, noService: true });
    const home = world.ctx.paths.home;
    expect(state).toMatchObject({ manual: expect.stringContaining(`FACTA_HOME=`) });
    expect(state).toMatchObject({ manual: expect.stringContaining(home) });
  });
});

describe("the PowerShell form", () => {
  it("sets the home and unsets the profile", async () => {
    const world = await ready("my facta's home");
    const home = world.ctx.paths.home.replaceAll("'", "''");
    expect(npxForHome({ ...world.ctx, platform: "win32" }, "uninstall", { CLAUDE_CONFIG_DIR: null })).toBe(
      `$env:CLAUDE_CONFIG_DIR=$null; $env:FACTA_HOME='${home}'; ${NPX} uninstall`,
    );
  });
});

describe("the claude command to run by hand", () => {
  const without = (world: FakeWorld, env: NodeJS.ProcessEnv): InitContext => ({
    ...world.ctx,
    env: { ...world.ctx.env, ...env, PATH: join(world.root, "no-bin") },
  });

  it("names the profile this run was given", async () => {
    const world = await ready("fh");
    const dir = join(world.userHome, ".claude");
    const state = join(dir, ".claude.json");
    await writeFile(state, await readFile(join(world.userHome, ".claude.json"), "utf8"));
    const run = await uninstall(without(world, { CLAUDE_CONFIG_DIR: dir }), world);
    const set = process.platform === "win32" ? `$env:CLAUDE_CONFIG_DIR='${dir}';` : `CLAUDE_CONFIG_DIR=${dir}`;
    expect(run.out).toContain(`${set} claude mcp remove facta --scope user`);
  });

  it("is plain without one", async () => {
    const world = await ready("fh");
    const run = await uninstall(without(world, {}), world);
    expect(run.out).toContain("To remove the MCP server by hand: claude mcp remove facta --scope user");
  });
});

describe("what is said to be kept", () => {
  it("is nothing for a home that holds nothing of Facta's", async () => {
    const world = await makeWorld();
    await mkdir(world.ctx.paths.home, { recursive: true });
    await writeFile(join(world.ctx.paths.home, "notes.txt"), "mine");
    expect(await command(world.ctx)).not.toContain("Kept in ");
  });
});
