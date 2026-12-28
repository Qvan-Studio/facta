import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DaemonRefusedError, type InitContext } from "../../../src/cli/init-steps/index.ts";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { ServiceError } from "../../../src/cli/service/index.ts";
import { uninstallSteps } from "../../../src/cli/uninstall-steps/index.ts";
import { useWorlds, type FakeWorld } from "../init-steps/context.ts";
import { codexOf, programsThere, settingsOf, setUp, stateOf, uninstall } from "./world.ts";

const makeWorld = useWorlds();
const ready = async (options?: Parameters<typeof makeWorld>[0]): Promise<FakeWorld> => setUp(await makeWorld(options));
const json = async (path: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
const mcpRemovals = (world: FakeWorld): string[][] => world.claudeCalls.filter((args) => args[1] === "remove");

describe("the steps of facta uninstall", () => {
  it("run the agents first, then the service, the daemon and the programs; data only with --purge", () => {
    const names = (purge: boolean): string[] => uninstallSteps(purge).map((step) => step.name);
    expect(names(false)).toEqual(["claude-code", "codex", "service", "daemon", "programs"]);
    expect(names(true)).toEqual(["claude-code", "codex", "service", "daemon", "programs", "data"]);
  });

  it("remove the agents' entries, the service, the daemon and the programs, and keep the data", async () => {
    const world = await ready();
    world.fake.daemonVersion = world.ctx.version;
    const { paths } = world.ctx;
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(0);
    expect(mcpRemovals(world)).toEqual([["mcp", "remove", "facta", "--scope", "user"]]);
    expect((await json(stateOf(world))).mcpServers).toEqual({});
    expect(await json(settingsOf(world))).toEqual({});
    expect(await readFile(codexOf(world), "utf8")).toBe("");
    expect(world.fake.service.calls).toEqual(["uninstall"]);
    expect(world.fake.shutdowns).toBe(1);
    expect(existsSync(installLayout(paths.home).current)).toBe(false);
    expect(existsSync(installLayout(paths.home).versionsDir)).toBe(false);
    for (const kept of [paths.token, paths.deviceKeys, paths.config]) expect(existsSync(kept)).toBe(true);
    expect(run.out).toContain(settingsOf(world));
  });

  it("find nothing to do on a second run", async () => {
    const world = await ready();
    await uninstall(world.ctx, world);
    world.claudeCalls.length = 0;
    world.fake.service.calls.length = 0;
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(0);
    expect(run.out).not.toMatch(/^[→✗-] /m);
    expect(mcpRemovals(world)).toEqual([]);
    expect(world.fake.service.calls).toEqual([]);
  });
});

describe("what belongs to another Facta home", () => {
  const OTHER = "/made-up/other/current/node_modules/@qvan-studio/facta/bin/facta.js";

  it("is left, with a note", async () => {
    const world = await ready();
    const settings = { hooks: { Stop: [{ hooks: [{ type: "command", command: "/made-up/node", args: [OTHER, "hook", "stop"] }] }] } };
    await writeFile(settingsOf(world), JSON.stringify(settings));
    await writeFile(stateOf(world), JSON.stringify({ mcpServers: { facta: { command: "n", args: [OTHER, "mcp"] } } }));
    const toml = `[mcp_servers.facta]\ncommand = "n"\nargs = ["${OTHER}", "mcp"]\n`;
    await writeFile(codexOf(world), toml);
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(0);
    expect(mcpRemovals(world)).toEqual([]);
    expect(await json(settingsOf(world))).toEqual(settings);
    expect(await readFile(codexOf(world), "utf8")).toBe(toml);
    expect(run.out).toContain("another Facta");
    expect(programsThere(world)).toBe(false);
  });

  it("includes its service", async () => {
    const world = await ready();
    world.fake.service.installed = false; // registration() is "none": the definition is another home's
    world.fake.service.blocker = { kind: "foreign", home: "/made-up/other" };
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(0);
    expect(world.fake.service.calls).toEqual([]);
    expect(run.out).toContain("/made-up/other");
    expect(programsThere(world)).toBe(false);
  });

  it("includes a service of which nobody can tell the home, with the command that removes it", async () => {
    const world = await ready();
    world.fake.service.installed = false;
    world.fake.service.blocker = { kind: "foreign", home: null };
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(0);
    expect(world.fake.service.calls).toEqual([]);
    expect(run.out).toContain(
      "A launchd service of Facta's name is registered, but it cannot be told which home it runs. " +
        "It is left as it is. If it is this home's, remove it: made-up remove command",
    );
    expect(run.out).not.toContain("another home");
    expect(programsThere(world)).toBe(false);
  });
});

describe("a step that fails", () => {
  it("does not stop the others, and says what to do by hand", async () => {
    const world = await ready();
    await writeFile(codexOf(world), "[[[");
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(1);
    expect(run.out).toContain(`Delete [mcp_servers.facta] from ${codexOf(world)}`);
    expect(await json(settingsOf(world))).toEqual({});
    expect(world.fake.service.calls).toEqual(["uninstall"]);
    expect(programsThere(world)).toBe(false);
  });

  it("is the MCP server still there after claude mcp remove", async () => {
    const world = await ready();
    const exec: InitContext["exec"] = () => Promise.resolve({ code: 0, stdout: "", stderr: "" });
    const run = await uninstall({ ...world.ctx, exec }, world);
    expect(run.code).toBe(1);
    expect(run.out).toContain("claude mcp remove facta --scope user");
    expect(await json(settingsOf(world))).toEqual({});
    expect(programsThere(world)).toBe(false);
  });

  it("is not a missing claude program: the command is printed", async () => {
    const world = await ready();
    const env = { ...world.ctx.env, PATH: join(world.root, "no-bin") };
    const run = await uninstall({ ...world.ctx, env }, world);
    expect(run.code).toBe(0);
    expect(run.out).toContain("claude mcp remove facta --scope user");
    expect(mcpRemovals(world)).toEqual([]);
    expect(await json(settingsOf(world))).toEqual({});
  });
});

describe("what to do by hand", () => {
  it("still names the MCP command when settings.json cannot be read and claude is not on PATH", async () => {
    const world = await ready();
    await writeFile(settingsOf(world), "{ not json");
    const env = { ...world.ctx.env, PATH: join(world.root, "no-bin") };
    const run = await uninstall({ ...world.ctx, env }, world);
    expect(run.code).toBe(1);
    expect(run.out).toContain("claude mcp remove facta --scope user");
  });
});

describe("the programs stay while something still points at them", () => {
  it("is a hook in settings.json that cannot be read", async () => {
    const world = await ready();
    await writeFile(settingsOf(world), "{ not json");
    const run = await uninstall(world.ctx, world, true);
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/✗ programs .*settings\.json/);
    expect(programsThere(world)).toBe(true);
    // And then the data stays too.
    expect(existsSync(world.ctx.paths.token)).toBe(true);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("is a hook that could not be removed", async () => {
    const world = await ready();
    const configDir = join(world.userHome, ".claude");
    await chmod(configDir, 0o500);
    try {
      const run = await uninstall(world.ctx, world);
      expect(run.code).toBe(1);
      expect(run.out).toMatch(/✗ programs .*hooks in /);
      expect(programsThere(world)).toBe(true);
    } finally {
      await chmod(configDir, 0o700);
    }
  });

  it("is a service that is still registered", async () => {
    const world = await ready();
    world.fake.service.unreachable = true;
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(1);
    expect(world.fake.service.calls).toEqual([]);
    expect(run.out).toMatch(/✗ service /);
    expect(run.out).toMatch(/✗ programs .*service/);
    expect(programsThere(world)).toBe(true);
  });

  it("is a service that the service manager could not remove, until a second run does", async () => {
    const world = await ready();
    world.fake.service.uninstallError = new ServiceError("systemctl --user disable --now facta.service failed: made-up refusal");
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/✗ service .*failed: made-up refusal/);
    expect(run.out).toContain("\n  To finish, run: made-up remove command\n  Then run: ");
    expect(run.out).toMatch(/✗ programs .*service/);
    expect(programsThere(world)).toBe(true);
    world.fake.service.uninstallError = null;
    expect((await uninstall(world.ctx, world)).code).toBe(0);
    expect(programsThere(world)).toBe(false);
  });

  it("is a service that is still there after its removal, with the command to run", async () => {
    const world = await ready();
    const service = { ...world.ctx.service!, uninstall: () => Promise.resolve() };
    const run = await uninstall({ ...world.ctx, service }, world);
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/✗ service .*still registered/);
    expect(run.out).toContain("\n  To finish, run: made-up remove command\n  Then run: ");
  });

  // A Windows task can be registered without its definition file, so no line may point at that file.
  it("names a Windows task by what it is, not by its definition file", async () => {
    const world = await ready();
    const service = { ...world.ctx.service!, kind: "schtasks" as const };
    const removed = await uninstall({ ...world.ctx, service }, world);
    expect(removed.out).toMatch(/→ service +remove Facta's task in Task Scheduler\n/);
    expect(removed.out).not.toContain("made-up.plist");
    const other = await ready();
    const stuck = { ...other.ctx.service!, kind: "schtasks" as const, uninstall: () => Promise.resolve() };
    const run = await uninstall({ ...other.ctx, service: stuck }, other);
    expect(run.out).toMatch(/✗ programs .*still used by Facta's task in Task Scheduler/);
    expect(run.out).not.toContain("made-up.plist");
  });

  it("is a daemon that still answers after it was asked to stop", async () => {
    const world = await ready();
    world.fake.daemonVersion = world.ctx.version;
    const daemon = { ...world.ctx.daemon, shutdown: () => Promise.resolve() };
    const run = await uninstall({ ...world.ctx, daemon }, world, true);
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/✗ daemon /);
    expect(run.out).toMatch(/✗ programs .*daemon/);
    expect(programsThere(world)).toBe(true);
    expect(existsSync(world.ctx.paths.token)).toBe(true);
  });

  it("is a daemon that refuses this version", async () => {
    const world = await ready();
    world.fake.daemonError = new DaemonRefusedError(4242);
    world.fake.shutdownError = new DaemonRefusedError(4242);
    const info = { pid: 4242, httpPort: null, protocolVersion: "9.0", daemonVersion: "9.0.0", socketPath: "/made-up.sock" };
    await writeFile(world.ctx.paths.daemonInfo, JSON.stringify({ ...info, startedAt: "2026-12-15T10:00:00.000Z" }));
    const run = await uninstall(world.ctx, world, true);
    expect(run.code).toBe(1);
    expect(run.out).toContain("4242");
    expect(programsThere(world)).toBe(true);
    expect(existsSync(world.ctx.paths.token)).toBe(true);
  });

  it("is not a leftover MCP entry", async () => {
    const world = await ready();
    const exec: InitContext["exec"] = () => Promise.resolve({ code: 1, stdout: "", stderr: "made-up failure" });
    await uninstall({ ...world.ctx, exec }, world);
    expect(programsThere(world)).toBe(false);
  });
});

describe("a daemon that stopped listening but has not exited", () => {
  const info = (pid: number): string =>
    JSON.stringify({
      pid,
      httpPort: null,
      protocolVersion: "1.0",
      daemonVersion: "0.0.9",
      socketPath: "/made-up.sock",
      startedAt: "2026-12-15T10:00:00.000Z",
    });

  it("holds back the programs and the data", async () => {
    const world = await ready();
    await writeFile(world.ctx.paths.daemonInfo, info(process.pid)); // a live process, and nothing answers
    const run = await uninstall(world.ctx, world, true);
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/✗ daemon /);
    expect(run.out).toMatch(/✗ data /);
    expect(existsSync(world.ctx.paths.token)).toBe(true);
    // The pid may be another program's by now: the file can go.
    expect(run.out).toContain(`If no Facta daemon runs, delete ${world.ctx.paths.daemonInfo}`);
  });

  it("is not a crashed daemon's file", async () => {
    const world = await ready();
    await writeFile(world.ctx.paths.daemonInfo, info(2 ** 22 + 12345)); // no such process
    const run = await uninstall(world.ctx, world, true);
    expect(run.code).toBe(0);
    expect(existsSync(world.ctx.paths.home)).toBe(false);
  });
});

describe("the programs step", () => {
  it("leaves what it does not know in versions/", async () => {
    const world = await ready();
    const { versionsDir } = installLayout(world.ctx.paths.home);
    await writeFile(join(versionsDir, "notes.txt"), "mine");
    await mkdir(join(versionsDir, "mine"));
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(0);
    expect((await readdir(versionsDir)).sort()).toEqual(["mine", "notes.txt"]);
    // Nothing of Facta's is left, so a second run has nothing to do.
    expect((await uninstall(world.ctx, world)).out).not.toMatch(/^→ /m);
  });

  it.skipIf(process.platform === "win32")("removes a versions/ that is a link as a link", async () => {
    const world = await ready();
    const { versionsDir } = installLayout(world.ctx.paths.home);
    const elsewhere = join(world.root, "elsewhere");
    await rename(versionsDir, elsewhere);
    await symlink(elsewhere, versionsDir);
    const run = await uninstall(world.ctx, world);
    expect(run.code).toBe(0);
    expect(existsSync(versionsDir)).toBe(false);
    expect(existsSync(join(elsewhere, world.ctx.version))).toBe(true);
    expect(run.out).toContain(elsewhere);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("fails when a version cannot be removed, on POSIX", async () => {
    const world = await ready();
    const { versionsDir } = installLayout(world.ctx.paths.home);
    await chmod(versionsDir, 0o500); // nothing in it can be renamed
    try {
      const posix = await uninstall(world.ctx, world);
      expect(posix.code).toBe(1);
      expect(posix.out).toContain(versionsDir);
      // Windows: a running node.exe cannot be renamed. That is a note.
      const windows = await uninstall({ ...world.ctx, platform: "win32" }, world);
      expect(windows.code).toBe(0);
      expect(windows.out).toContain(join(versionsDir, world.ctx.version));
    } finally {
      await chmod(versionsDir, 0o700);
      await rm(versionsDir, { recursive: true, force: true });
    }
  });
});
