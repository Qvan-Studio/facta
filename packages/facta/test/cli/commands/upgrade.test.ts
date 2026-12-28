import { mkdir, readlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runUpgrade, type UpgradeIo } from "../../../src/cli/commands/upgrade.ts";
import type { ExecResult } from "../../../src/cli/exec.ts";
import { DaemonRefusedError } from "../../../src/cli/init-steps/index.ts";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { writeDaemonInfo } from "../../../src/home/daemon-info.ts";
import { entryIn } from "../../../src/home/install-paths.ts";
import { FACTA_VERSION } from "../../../src/ipc/version.ts";
import { folderContents } from "../../support/folder-contents.ts";
import { runStep, useWorlds, type FakeWorld } from "../init-steps/context.ts";
import { FOREIGN } from "../install/foreign-homes.ts";

/* `facta upgrade` over a fake world. The npm registry is a fake runner: nothing contacts it. */

interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly npm: string[];
}

interface Options {
  readonly args?: readonly string[];
  /** What `npm view` answers. */
  readonly registry?: ExecResult;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly exec?: UpgradeIo["exec"];
  readonly inherit?: UpgradeIo["inherit"];
}

const published = (version: string): ExecResult => ({ code: 0, stdout: `${version}\n`, stderr: "" });
const NOT_FOUND: ExecResult = { code: 1, stdout: "", stderr: "npm error code E404\nnpm error 404 Not Found\n" };

async function upgrade(world: FakeWorld, options: Options = {}): Promise<Run> {
  const { args = [], registry = published("9.0.0") } = options;
  const out: string[] = [];
  const err: string[] = [];
  const npm: string[] = [];
  const io: UpgradeIo = {
    platform: options.platform ?? "linux", // only the support check and the npm command read it
    arch: "x64",
    env: options.env ?? {},
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    createContext: ({ print, progress }, { systemNode }) => {
      npm.push(...(systemNode ? ["context with --system-node"] : []));
      return Promise.resolve({ ...world.ctx, print, progress });
    },
    exec: options.exec ?? ((program, words) => {
      npm.push([program, ...words].join(" "));
      return Promise.resolve(registry);
    }),
    inherit: options.inherit ?? ((program, words) => {
      npm.push(`inherit ${[program, ...words].join(" ")}`);
      return Promise.resolve(7);
    }),
  };
  const code = await runUpgrade(args, io);
  return { code, out: out.join("\n"), err: err.join("\n"), npm };
}

describe("facta upgrade", () => {
  const makeWorld = useWorlds();

  /** A home set up with this version and, unless asked not to, its service running. */
  async function setUp({ service = true } = {}): Promise<FakeWorld> {
    const world = await makeWorld();
    const ctx = { ...world.ctx, installService: service };
    for (const name of ["home", "version", "launchers", "current", "service"]) await runStep(name, ctx);
    world.fake.service.calls.length = 0;
    return world;
  }

  /** The same world running the package of another version. */
  async function running(world: FakeWorld, version: string): Promise<FakeWorld> {
    const manifest = join(world.root, "pkg", "node_modules", "@qvan-studio", "facta", "package.json");
    await writeFile(manifest, JSON.stringify({ name: "@qvan-studio/facta", version, dependencies: { a: "1" } }));
    return { ...world, ctx: { ...world.ctx, version } };
  }

  const current = (world: FakeWorld): Promise<string> => readlink(installLayout(world.ctx.paths.home).current);

  it("switches to a newer package, restarts the service and checks the version", async () => {
    const world = await setUp();
    const run = await upgrade(await running(world, "9.0.0"));
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(await current(world)).toContain("9.0.0");
    expect(world.fake.service.calls).toEqual(["restart"]);
    expect(world.fake.daemonVersion).toBe("9.0.0");
    expect(world.claudeCalls.some((args) => args[1] === "add")).toBe(true);
    expect(run.npm).toEqual([]);
  });

  it("goes back, prints the log path and exits 1 when the new daemon does not come up", async () => {
    const world = await setUp();
    world.fake.service.broken = ["9.0.0"];
    const run = await upgrade(await running(world, "9.0.0"));
    expect(run.code).toBe(1);
    expect(run.out).toContain(world.ctx.paths.daemonLog);
    expect(run.out).toContain(`Switched current back to ${FACTA_VERSION}`);
    expect(await current(world)).toContain(FACTA_VERSION);
    expect(world.fake.daemonVersion).toBe(FACTA_VERSION);
    expect(world.fake.service.calls).toEqual(["restart", "restart"]);
  });

  it.each([
    [FACTA_VERSION, true],
    ["0.0.9", false],
  ])("counts a refusing daemon that daemon.json calls %s as the restored one: %s", async (named, restoredIsUp) => {
    const world = await setUp();
    world.fake.service.broken = ["9.0.0"];
    const newer = await running(world, "9.0.0");
    // Once current is back, the restored daemon listens but speaks an older protocol.
    const restored = {
      ...newer.ctx.daemon,
      version: async (): Promise<string | null> => {
        const version = await newer.ctx.daemon.version();
        if (version === FACTA_VERSION && (await current(world)).includes(FACTA_VERSION)) throw new DaemonRefusedError(4242);
        return version;
      },
    };
    await writeDaemonInfo(world.ctx.paths, {
      pid: 4242,
      httpPort: null,
      protocolVersion: "1.0",
      daemonVersion: named,
      socketPath: "/made/up.sock",
      startedAt: "2026-12-15T10:00:00.000Z",
    });
    const run = await upgrade({ ...newer, ctx: { ...newer.ctx, daemon: restored } });
    expect(run.code).toBe(1);
    expect(run.out.includes(`Facta ${FACTA_VERSION} is running again.`)).toBe(restoredIsUp);
    expect(run.out.includes(`daemon ${FACTA_VERSION} did not start`)).toBe(!restoredIsUp);
  });

  it("only asks the daemon to stop when no service is installed, and installs none", async () => {
    const world = await setUp({ service: false });
    world.fake.daemonVersion = FACTA_VERSION;
    const run = await upgrade(await running(world, "9.0.0"));
    expect(run.code).toBe(0);
    expect(world.fake.shutdowns).toBe(1);
    expect(world.fake.service.calls).toEqual([]);
  });

  it("keeps the new version and says what to stop when an old daemon refuses it", async () => {
    const world = await setUp();
    Object.assign(world.fake, { daemonError: new DaemonRefusedError(4242), shutdownError: new Error("Run `facta upgrade`.") });
    world.fake.service.holder = true;
    const run = await upgrade(await running(world, "9.0.0"));
    expect(run.code).toBe(1);
    expect(run.out).toContain("(pid 4242)");
    expect(run.out).not.toContain("Switched current back");
    expect(run.out).not.toContain("facta upgrade`");
    expect(await current(world)).toContain("9.0.0");
    expect(world.claudeCalls.some((args) => args[1] === "add")).toBe(true);
  });

  it("keeps a definition it cannot reach, as over SSH on a Mac", async () => {
    const world = await setUp();
    world.fake.service.loaded = false;
    const ctx = { ...world.ctx, service: { ...world.ctx.service!, state: () => Promise.resolve("unavailable" as const) } };
    expect((await upgrade(await running({ ...world, ctx }, "9.0.0"))).code).toBe(0);
    expect(world.fake.service.installed).toBe(true);
  });

  it("passes --system-node on to the steps", async () => {
    const world = await setUp();
    const run = await upgrade(await running(world, "9.0.0"), { args: ["--system-node"] });
    expect(run).toMatchObject({ code: 0, npm: ["context with --system-node"] });
  });

  it("says when this version is already installed", async () => {
    const world = await setUp();
    const run = await upgrade(world);
    expect(run).toMatchObject({ code: 0, out: `already at ${FACTA_VERSION}` });
    expect(world.fake.service.calls).toEqual([]);
  });

  it("refuses to downgrade without --force", async () => {
    const world = await setUp();
    const older = await running(world, "0.0.9");
    const run = await upgrade(older);
    expect(run).toMatchObject({ code: 2, err: `facta upgrade: refusing to downgrade ${FACTA_VERSION} → 0.0.9; pass --force` });
    expect(await current(world)).toContain(FACTA_VERSION);
    expect((await upgrade(older, { args: ["--force"] })).code).toBe(0);
    expect(await current(world)).toContain("0.0.9");
  });

  describe.each([[[]], [["--force"]]])("with %j", (args) => {
    it.each(FOREIGN)("refuses a home where current is %s, and changes nothing", async (_name, arrange) => {
      const world = await setUp();
      const message = await arrange(world.ctx.paths.home);
      const before = await folderContents(world.root);
      const run = await upgrade(world, { args });
      expect(run).toEqual({ code: 1, out: "", err: `facta upgrade: ${message}`, npm: [] });
      expect(await folderContents(world.root)).toEqual(before);
      expect(world.fake.service.calls).toEqual([]);
    });
  });

  it("asks for init first", async () => {
    const run = await upgrade(await makeWorld());
    expect(run.code).toBe(1);
    expect(run.err).toContain("run npx --ignore-scripts @qvan-studio/facta init");
  });

  it("exits 2 on an unknown flag", async () => {
    expect((await upgrade(await makeWorld(), { args: ["--yes"] })).code).toBe(2);
  });
});

describe("facta upgrade run from the installed copy", () => {
  const makeWorld = useWorlds();

  async function installed(): Promise<FakeWorld> {
    const world = await makeWorld();
    for (const name of ["home", "version", "launchers", "current"]) await runStep(name, world.ctx);
    return { ...world, ctx: { ...world.ctx, entryPath: entryIn(installLayout(world.ctx.paths.home).current) } };
  }

  it("runs the latest package with npx and returns its exit code", async () => {
    const run = await upgrade(await installed());
    expect(run.code).toBe(7);
    expect(run.npm).toEqual([
      "npm view @qvan-studio/facta version",
      "inherit npx --yes --ignore-scripts @qvan-studio/facta@latest upgrade",
    ]);
  });

  it("starts both from the Facta home, by the full path of what is on PATH, on Windows", async () => {
    const world = await installed();
    const bin = join(world.root, "npm-bin");
    await mkdir(bin);
    for (const file of ["npm.cmd", "npx.cmd"]) await writeFile(join(bin, file), "made up");
    const env = { PATH: `.;${bin}`, PATHEXT: ".CMD" };
    const started: unknown[] = [];
    await upgrade(world, {
      platform: "win32",
      env,
      exec: async (program, _args, options) => (started.push([program, options?.cwd, options?.env]), published("9.0.0")),
      inherit: async (program, _args, options) => (started.push([program, options.cwd, options.env]), 0),
    });
    const childEnv = { ...env, NoDefaultCurrentDirectoryInExePath: "1" };
    const home = world.ctx.paths.home;
    expect(started).toEqual([
      [join(bin, "npm.cmd"), home, childEnv],
      [join(bin, "npx.cmd"), home, childEnv],
    ]);
  });

  it("passes its flags on to the latest package", async () => {
    const run = await upgrade(await installed(), { args: ["--system-node", "--force"] });
    expect(run.npm.at(-1)).toBe("inherit npx --yes --ignore-scripts @qvan-studio/facta@latest upgrade --force --system-node");
  });

  it("says when the registry has nothing newer", async () => {
    const run = await upgrade(await installed(), { registry: published(FACTA_VERSION) });
    expect(run).toMatchObject({ code: 0, out: `already at ${FACTA_VERSION}` });
    expect(run.npm).toHaveLength(1);
  });

  it("says so when the package is not on the registry", async () => {
    const run = await upgrade(await installed(), { registry: NOT_FOUND });
    expect(run.code).toBe(1);
    expect(run.err).toBe("facta upgrade: @qvan-studio/facta is not published to the npm registry yet, so there is nothing to upgrade to");
    expect(run.npm).toHaveLength(1);
  });

  it.each([
    [{ code: 1, stdout: "", stderr: "npm error network made up\n" }, "network made up"],
    [{ code: null, stdout: "", stderr: "spawn npm ENOENT" }, "ENOENT"],
    [{ code: 0, stdout: "not a version", stderr: "" }, "no version"],
  ])("says why the registry could not be asked (%j)", async (registry, message) => {
    const run = await upgrade(await installed(), { registry });
    expect(run.code).toBe(1);
    expect(run.err).toContain(message);
    expect(run.npm).toHaveLength(1);
  });
});
