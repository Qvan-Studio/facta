import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "smol-toml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runInit, type InitIo } from "../../../src/cli/commands/init.ts";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { launcherName } from "../../../src/cli/install/launchers.ts";
import { chooseNode } from "../../../src/cli/install/node-path.ts";
import { ServiceRefusedError } from "../../../src/cli/service/index.ts";
import { nodeIn } from "../../../src/home/install-paths.ts";
import { nextSteps } from "../../../src/cli/next-steps.ts";
import { factaPaths } from "../../../src/home/paths.ts";
import { FACTA_VERSION } from "../../../src/ipc/version.ts";
import { folderContents } from "../../support/folder-contents.ts";
import { snapshot, useWorlds, type FakeWorld } from "../init-steps/context.ts";
import { FOREIGN } from "../install/foreign-homes.ts";

const DAEMON_INFO = {
  httpPort: 4000,
  protocolVersion: "1.0",
  daemonVersion: "0.0.9",
  socketPath: "/tmp/made-up.sock",
  startedAt: "2026-12-15T10:00:00.000Z",
};

interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

async function init(world: FakeWorld, args: readonly string[] = ["--yes"], io: Partial<InitIo> = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runInit(args, {
    platform: world.ctx.platform,
    arch: world.ctx.arch,
    isTTY: false,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    confirm: () => Promise.reject(new Error("no prompt expected")),
    createContext: ({ print, progress }) => Promise.resolve({ ...world.ctx, print, progress }),
    ...io,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const settingsOf = (world: FakeWorld): string => join(world.userHome, ".claude", "settings.json");
const codexOf = (world: FakeWorld): string => join(world.userHome, ".codex", "config.toml");
const adds = (world: FakeWorld): string[][] => world.claudeCalls.filter((args) => args[1] === "add");
const HOOKS_HEADING = "Add these hooks to ";
/** chmod denies nothing on Windows, or to root. */
const canDeny = process.platform !== "win32" && process.getuid?.() !== 0;

/** The JSON `init` printed for the user to paste into settings.json. */
function printedHooks(out: string): string {
  const after = out.slice(out.indexOf(HOOKS_HEADING));
  return after.slice(after.indexOf("{"), after.indexOf("\n}") + 2);
}

function expectInstalled({ ctx }: FakeWorld): void {
  expect(existsSync(ctx.paths.token)).toBe(true);
  expect(existsSync(ctx.factaEntry)).toBe(true);
}

describe("facta init, before any work", () => {
  const makeWorld = useWorlds();

  it.each([
    ["darwin", "x64", "does not support Intel Macs"],
    ["win32", "arm64", "does not support win32/arm64"],
  ] as const)("on %s/%s exits 1 without building a context or creating anything", async (platform, arch, message) => {
    const world = await makeWorld();
    const before = await snapshot(world.root);
    const createContext = vi.fn();
    const run = await init(world, ["--yes"], { platform, arch, createContext });
    expect(run).toMatchObject({ code: 1, out: "" });
    expect(run.err).toContain(message);
    expect(createContext).not.toHaveBeenCalled();
    expect(await snapshot(world.root)).toEqual(before);
  });

  it("exits 2 without a terminal and without --yes, before anything else", async () => {
    const world = await makeWorld();
    const createContext = vi.fn();
    const run = await init(world, [], { createContext });
    expect(run.code).toBe(2);
    expect(run.err).toContain("run again with --yes to continue non-interactively");
    expect(createContext).not.toHaveBeenCalled();
  });

  it("exits 2 on an unknown flag", async () => {
    const world = await makeWorld();
    expect((await init(world, ["--relay"])).code).toBe(2);
  });
});

describe("facta init", () => {
  const makeWorld = useWorlds();

  it("sets up the home, the install and both agents", async () => {
    const world = await makeWorld();
    const run = await init(world, ["--yes", "--no-service"]);
    expect(run).toMatchObject({ code: 0, err: "" });
    const { paths, factaEntry, nodePath } = world.ctx;
    if (process.platform !== "win32") {
      expect((await stat(paths.home)).mode & 0o777).toBe(0o700);
      expect((await stat(paths.token)).mode & 0o777).toBe(0o600);
    }
    expect(existsSync(paths.deviceKeys)).toBe(true);
    expect(JSON.parse(await readFile(paths.config, "utf8"))).toEqual({ daemon: { httpPort: 0 }, relay: null, sync: { mode: "auto", intervalSeconds: 30 }, logLevel: "info" });
    expect(await readlink(installLayout(paths.home).current)).toContain(FACTA_VERSION);
    expect(existsSync(factaEntry)).toBe(true);
    expect(adds(world)).toEqual([
      ["mcp", "add", "--transport", "stdio", "--scope", "user", "facta", "--", nodePath, factaEntry, "mcp", "--agent", "claude-code"],
    ]);
    const settings = JSON.parse(await readFile(settingsOf(world), "utf8")) as { hooks: object };
    expect(Object.keys(settings.hooks).sort()).toEqual(["SessionEnd", "SessionStart", "UserPromptSubmit"]);
    expect(parse(await readFile(codexOf(world), "utf8"))).toMatchObject({
      mcp_servers: { facta: { command: nodePath, args: [factaEntry, "mcp", "--agent", "codex"] } },
    });
    for (const name of ["preflight", "home", "token", "identity", "config", "model", "version", "launchers", "current"]) {
      expect(run.out).toMatch(new RegExp(`^[✓→] ${name} `, "m"));
    }
    expect(run.out).toMatch(/^→ claude-code /m);
    expect(run.out).toMatch(/^→ codex /m);
  });

  it("prints neither the token, the key seed nor what is in the user's files", async () => {
    const world = await makeWorld();
    await writeFile(settingsOf(world), '{"env":{"ACME":"made-up-secret-1"}}');
    await writeFile(codexOf(world), 'api_key = "made-up-secret-2"\n');
    const run = await init(world);
    const token = await readFile(world.ctx.paths.token, "utf8");
    const keys = JSON.parse(await readFile(world.ctx.paths.deviceKeys, "utf8")) as { device: { signSeed: string } };
    const printed = `${run.out}\n${run.err}\n${world.printed.join("\n")}`;
    for (const secret of [token, keys.device.signSeed, "made-up-secret-1", "made-up-secret-2"]) {
      expect(printed).not.toContain(secret);
    }
  });

  it("changes nothing the second time", async () => {
    const world = await makeWorld();
    await init(world);
    const before = await snapshot(world.root, { directories: false });
    const added = adds(world).length;
    const run = await init(world);
    expect(run.code).toBe(0);
    expect(await snapshot(world.root, { directories: false })).toEqual(before);
    expect(adds(world)).toHaveLength(added);
    expect(run.out).not.toMatch(/^→/m);
  });

  const RESTART = "Facta is set up. Restart any open agent sessions so they load it.";
  /** The command as `nextSteps` prints it; its own tests say what that is. */
  const checkLine = (world: FakeWorld): string =>
    nextSteps({ home: world.ctx.paths.home, platform: world.ctx.platform, agentsChanged: false }).trimStart();

  it("ends with what to do next, naming a launcher that is there", async () => {
    const world = await makeWorld();
    const run = await init(world, ["--yes", "--no-service"]);
    expect(run.code).toBe(0);
    expect(run.out.endsWith(`\n\n${RESTART}\n${checkLine(world)}`)).toBe(true);
    expect(existsSync(join(installLayout(world.ctx.paths.home).current, "bin", launcherName(world.ctx.platform)))).toBe(true);
  });

  it("ends with only the command to check on it when no agent changed", async () => {
    const world = await makeWorld();
    await init(world);
    const run = await init(world);
    expect(run.out.endsWith(`\n\n${checkLine(world)}`)).toBe(true);
    expect(run.out).not.toContain(RESTART);
  });

  it("says nothing of what is next when an agent fails or the question is answered no", async () => {
    const world = await makeWorld();
    const refused = await init(world, [], { isTTY: true, confirm: () => Promise.resolve(false) });
    world.fake.addFails = true;
    const failed = await init(world);
    expect([refused.code, failed.code]).toEqual([2, 1]);
    for (const run of [refused, failed]) {
      expect(run.out).not.toContain("To check on it");
      expect(run.out).not.toContain(RESTART);
    }
  });

  it("asks once when it has changes, and changes nothing when refused", async () => {
    const world = await makeWorld();
    const before = await snapshot(world.root);
    const confirm = vi.fn(() => Promise.resolve(false));
    const run = await init(world, [], { isTTY: true, confirm });
    expect(run.code).toBe(2);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(run.out).toContain(world.ctx.paths.home);
    expect(await snapshot(world.root)).toEqual(before);
  });

  it("goes on after a yes, and does not ask when there is nothing to change", async () => {
    const world = await makeWorld();
    const confirm = vi.fn(() => Promise.resolve(true));
    expect((await init(world, [], { isTTY: true, confirm })).code).toBe(0);
    expect((await init(world, [], { isTTY: true, confirm })).code).toBe(0);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("stops on a failed model download, with the URL and how to retry", async () => {
    const world = await makeWorld();
    const url = "https://models.example/resolve/model.onnx";
    world.fake.modelError = Object.assign(new Error(`Could not download ${url}: HTTP 503.`), { url });
    const run = await init(world);
    expect(run.code).toBe(1);
    expect(run.err).toContain(url);
    expect(run.err).toContain("run facta init again to retry");
    expect(run.err).not.toContain("    at ");
    expect(existsSync(installLayout(world.ctx.paths.home).versionsDir)).toBe(false);
    expect(existsSync(settingsOf(world))).toBe(false);
  });

  it("refuses an older package than the installed one, and changes nothing", async () => {
    const world = await makeWorld();
    await init(world);
    const before = await snapshot(world.root);
    const older = { ...world, ctx: { ...world.ctx, version: "0.0.9" } };
    const run = await init(older);
    expect(run.code).toBe(1);
    expect(run.err).toContain(`Facta ${FACTA_VERSION} is installed, which is newer than this package (0.0.9)`);
    expect(await snapshot(world.root)).toEqual(before);
  });

  it("refuses an older package when the home is reached by another path", async () => {
    const world = await makeWorld();
    await init(world);
    // A link above the home, as /tmp is on macOS: a home that is itself a link is refused anyway.
    const alias = join(world.root, "alias");
    await symlink(world.userHome, alias, "junction");
    const before = await snapshot(world.root);
    const paths = factaPaths({ ...world.ctx.env, FACTA_HOME: join(alias, "fh") });
    const run = await init({ ...world, ctx: { ...world.ctx, paths, version: "0.0.9" } });
    expect(run.code).toBe(1);
    expect(run.err).toContain(`Facta ${FACTA_VERSION} is installed, which is newer than this package (0.0.9)`);
    expect(await snapshot(world.root)).toEqual(before);
  });

  it.each(FOREIGN)("refuses a home where current is %s, and changes nothing", async (_name, arrange) => {
    const world = await makeWorld();
    const message = await arrange(world.ctx.paths.home);
    const before = await folderContents(world.root);
    const run = await init(world);
    expect(run).toEqual({ code: 1, out: "", err: `facta init: ${message}` });
    expect(await folderContents(world.root)).toEqual(before);
  });

  it("sets current again when the version it led to was deleted", async () => {
    const world = await makeWorld();
    await init(world);
    const layout = installLayout(world.ctx.paths.home);
    await rm(layout.versionDir(FACTA_VERSION), { recursive: true });
    expect(await init(world)).toMatchObject({ code: 0, err: "" });
    expectInstalled(world);
  });

  it("switches current to a newer package and stops the running daemon", async () => {
    const world = await makeWorld();
    await init(world);
    world.fake.daemonVersion = FACTA_VERSION;
    const manifest = join(world.root, "pkg", "node_modules", "@qvan-studio", "facta", "package.json");
    await writeFile(manifest, JSON.stringify({ name: "@qvan-studio/facta", version: "9.0.0", dependencies: { a: "1" } }));
    const run = await init({ ...world, ctx: { ...world.ctx, version: "9.0.0" } });
    expect(run.code).toBe(0);
    expect(await readlink(installLayout(world.ctx.paths.home).current)).toContain("9.0.0");
    expect(world.fake.shutdowns).toBe(1);
  });

  it("leaves an invalid config.json alone and changes nothing", async () => {
    const world = await makeWorld();
    await mkdir(world.ctx.paths.home, { mode: 0o700 });
    await writeFile(world.ctx.paths.config, '{"logLevel":"loud"}');
    const before = await snapshot(world.root);
    const run = await init(world);
    expect(run.code).toBe(1);
    expect(run.err).toContain("config.json is invalid at: logLevel");
    expect(await snapshot(world.root)).toEqual(before);
  });
});

describe("facta init and the Node that agents run", () => {
  const makeWorld = useWorlds();

  /** A small file standing in for a Node binary; its content tells the copies apart. */
  async function fakeNode(world: FakeWorld, name: string): Promise<string> {
    const path = join(world.root, name);
    await writeFile(path, name);
    return realpath(path);
  }

  interface Running {
    readonly shared?: boolean;
    readonly args?: readonly string[];
  }

  /** `init` run by the Node at `execPath`, with the real choice of which Node to use. */
  function initOn(world: FakeWorld, execPath: string, { shared = false, args = ["--yes"] }: Running = {}): Promise<Run> {
    return init(world, args, {
      createContext: async ({ print, progress }, { systemNode }) => {
        const layout = installLayout(world.ctx.paths.home);
        const { version, platform } = world.ctx;
        const variables = { node_shared: shared };
        const node = await chooseNode({ layout, version, execPath, variables, systemNode, platform });
        return { ...world.ctx, print, progress, nodePath: node.nodePath, nodeCopyFrom: node.copyFrom };
      },
    });
  }

  const ownNode = (world: FakeWorld): string => nodeIn(installLayout(world.ctx.paths.home).current);
  const note = (nodePath: string): string => `Facta will use ${nodePath}. If you remove that Node, run init again.`;

  async function registered(world: FakeWorld): Promise<string[]> {
    const claude = adds(world).map((args) => args[args.indexOf("--") + 1] as string);
    const settings = JSON.parse(await readFile(settingsOf(world), "utf8")) as { hooks: Record<string, { hooks: { command: string }[] }[]> };
    const hooks = Object.values(settings.hooks).flatMap((groups) => groups.flatMap((group) => group.hooks.map((hook) => hook.command)));
    const codex = parse(await readFile(codexOf(world), "utf8")) as { mcp_servers: { facta: { command: string } } };
    const install = JSON.parse(await readFile(join(installLayout(world.ctx.paths.home).current, "install.json"), "utf8")) as { nodePath: string };
    return [...new Set([...claude, ...hooks, codex.mcp_servers.facta.command, install.nodePath])];
  }

  it("registers its own copy, and changes nothing whichever Node runs init again", async () => {
    const world = await makeWorld();
    const run = await initOn(world, await fakeNode(world, "node-a"));
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(run.out).toContain(`install Facta ${FACTA_VERSION} with its own Node ${process.versions.node} to `);
    expect(run.out).not.toContain("Facta will use");
    expect(await registered(world)).toEqual([ownNode(world)]);
    expect(await readFile(ownNode(world), "utf8")).toBe("node-a");

    const other = await fakeNode(world, "node-b");
    const before = await snapshot(world.root, { directories: false });
    for (const args of [["--yes"], ["--yes", "--system-node"]]) {
      const again = await initOn(world, other, { args });
      expect(again.code).toBe(0);
      expect(again.out).not.toMatch(/^→/m);
      expect(again.out).not.toContain("Facta will use");
    }
    expect(await snapshot(world.root, { directories: false })).toEqual(before);
  });

  it.each([
    ["a Node linked to shared libraries", { shared: true }],
    ["--system-node", { args: ["--yes", "--system-node"] }],
  ])("registers the running Node and says so with %s", async (_name, running) => {
    const world = await makeWorld();
    const execPath = await fakeNode(world, "node-a");
    const run = await initOn(world, execPath, running);
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(run.out).toContain(note(execPath));
    expect(run.out).not.toContain("with its own Node");
    expect(await registered(world)).toEqual([execPath]);
    expect(existsSync(ownNode(world))).toBe(false);

    const again = await initOn(world, execPath, running);
    expect(again.out).not.toContain("Facta will use");
  });

  it("follows a moved Node when the installed version has none of its own", async () => {
    const world = await makeWorld();
    await initOn(world, await fakeNode(world, "node-a"), { shared: true });
    const moved = await fakeNode(world, "node-b");
    const run = await initOn(world, moved);
    expect(run.code).toBe(0);
    expect(run.out).toMatch(/^→ launchers /m);
    expect(await registered(world)).toContain(moved);
    expect(existsSync(ownNode(world))).toBe(false);
  });

  it("brings the running Node with a new version and leaves the previous one its own", async () => {
    const world = await makeWorld();
    await initOn(world, await fakeNode(world, "node-a"));
    const manifest = join(world.root, "pkg", "node_modules", "@qvan-studio", "facta", "package.json");
    await writeFile(manifest, JSON.stringify({ name: "@qvan-studio/facta", version: "9.0.0", dependencies: { a: "1" } }));
    const newer = { ...world, ctx: { ...world.ctx, version: "9.0.0" } };
    expect((await initOn(newer, await fakeNode(world, "node-b"))).code).toBe(0);
    const layout = installLayout(world.ctx.paths.home);
    expect(await readFile(nodeIn(layout.versionDir("9.0.0")), "utf8")).toBe("node-b");
    expect(await readFile(nodeIn(layout.versionDir(FACTA_VERSION)), "utf8")).toBe("node-a");
    expect(await readFile(ownNode(world), "utf8")).toBe("node-b");
  });

  it("exits 1 and leaves the agents alone when the copy does not start", async () => {
    const world = await makeWorld();
    await writeFile(settingsOf(world), '{"model":"opus"}');
    await writeFile(codexOf(world), "# mine\n");
    const agents = () => Promise.all([settingsOf(world), codexOf(world)].map((file) => readFile(file, "utf8")));
    const before = await agents();
    world.fake.nodeCheck = { code: 134, stdout: "", stderr: "dyld: Library not loaded" };
    const run = await initOn(world, await fakeNode(world, "node-a"));
    expect(run.code).toBe(1);
    expect(run.err).toContain("Facta's copy of Node did not start: dyld: Library not loaded");
    expect(run.err).toContain("--system-node");
    expect(await readdir(installLayout(world.ctx.paths.home).versionsDir)).toEqual([]);
    expect(await agents()).toEqual(before);
    expect(world.claudeCalls.filter((args) => args[0] === "mcp")).toEqual([]);
  });
});

describe.runIf(canDeny)("facta init, when the system refuses an agent's file", () => {
  const locked: string[] = [];
  const makeWorld = useWorlds();
  // Registered after the worlds' own cleanup, so that it runs before it (hooks run last first).
  afterEach(async () => {
    await Promise.all(locked.splice(0).map((path) => chmod(path, 0o700)));
  });

  async function deny(path: string, mode: number): Promise<void> {
    await chmod(path, mode);
    locked.push(path);
  }

  /** settings.json as a dotfile manager leaves it: a link to a file in a read-only directory. */
  async function linkedSettings(world: FakeWorld): Promise<{ dir: string; target: string }> {
    const dir = join(world.root, "store");
    const target = join(dir, "settings.json");
    await mkdir(dir);
    await writeFile(target, "{}");
    await symlink(target, settingsOf(world));
    await deny(dir, 0o555);
    return { dir, target };
  }

  it("goes on when settings.json links into a read-only directory, and accepts the pasted hooks", async () => {
    const world = await makeWorld();
    const { dir, target } = await linkedSettings(world);
    const run = await init(world);
    expect(run.code).toBe(1);
    expect(run.err).toBe("");
    expect(run.out).toMatch(/^✗ claude-code .*settings\.json.*EACCES/m);
    expect(run.out).not.toContain("claude mcp add");
    expect(adds(world)).toHaveLength(1);
    expect(run.out).toMatch(/^→ codex /m);
    expect(await readFile(target, "utf8")).toBe("{}");

    await chmod(dir, 0o700);
    await writeFile(target, printedHooks(run.out));
    await chmod(dir, 0o555);
    const again = await init(world);
    expect(again.code).toBe(0);
    expect(again.out).toMatch(/^✓ claude-code /m);
  });

  // The plan can read this one, so the failure comes from the apply.
  it("shows the snippet when config.toml cannot be written", async () => {
    const world = await makeWorld();
    const dir = join(world.root, "store");
    await mkdir(dir);
    await writeFile(join(dir, "config.toml"), "");
    await symlink(join(dir, "config.toml"), codexOf(world));
    await deny(dir, 0o555);
    const run = await init(world);
    expect(run.code).toBe(1);
    expect(run.err).toBe("");
    expect(run.out).toMatch(/^✗ codex .*config\.toml.*EACCES/m);
    expect(run.out).toContain("[mcp_servers.facta]");
  });

  it("installs and registers Claude Code when config.toml cannot be read", async () => {
    const world = await makeWorld();
    await writeFile(codexOf(world), 'api_key = "made-up-secret"\n');
    await deny(codexOf(world), 0o000);
    const run = await init(world);
    expect(run.code).toBe(1);
    expect(run.err).toBe("");
    expectInstalled(world);
    expect(run.out).toMatch(/^→ claude-code /m);
    expect(adds(world)).toHaveLength(1);
    expect(run.out).toMatch(/^✗ codex .*config\.toml.*EACCES/m);
    expect(run.out).toContain("[mcp_servers.facta]");
    expect(run.out).not.toContain("made-up-secret");
  });

  it("installs, registers the MCP server and Codex when settings.json cannot be read", async () => {
    const world = await makeWorld();
    await writeFile(settingsOf(world), '{"env":{"ACME":"made-up-secret"}}');
    await deny(settingsOf(world), 0o000);
    const run = await init(world);
    expect(run.code).toBe(1);
    expect(run.err).toBe("");
    expectInstalled(world);
    expect(adds(world)).toHaveLength(1);
    expect(run.out).toMatch(/^✗ claude-code .*settings\.json.*EACCES/m);
    expect(run.out).toContain(HOOKS_HEADING);
    expect(run.out).toMatch(/^→ codex /m);
    expect(run.out).not.toContain("made-up-secret");
  });
});

describe("facta init, when an agent cannot be set up", () => {
  const makeWorld = useWorlds();

  it("finishes the other steps when settings.json is not JSON, and exits 1", async () => {
    const world = await makeWorld();
    await writeFile(settingsOf(world), "{ not json");
    const run = await init(world);
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/^✗ claude-code .*not valid JSON/m);
    expect(run.out).toContain(`${HOOKS_HEADING}${settingsOf(world)}`);
    expect(run.out).not.toContain("claude mcp add");
    expect(adds(world)).toHaveLength(1);
    expect(run.out).toMatch(/^→ codex /m);
    expect(await readFile(settingsOf(world), "utf8")).toBe("{ not json");
    expect(existsSync(codexOf(world))).toBe(true);
  });

  it("says present once the printed hooks are pasted", async () => {
    const world = await makeWorld();
    await writeFile(settingsOf(world), "{ not json");
    const hooks = printedHooks((await init(world)).out);
    await writeFile(settingsOf(world), hooks);
    const run = await init(world);
    expect(run.code).toBe(0);
    expect(run.out).toMatch(/^✓ claude-code /m);
    expect(await readFile(settingsOf(world), "utf8")).toBe(hooks);
  });

  it("gives both the command and the hooks when both fail", async () => {
    const world = await makeWorld();
    world.fake.addFails = true;
    await writeFile(settingsOf(world), "{ not json");
    const run = await init(world);
    expect(run.code).toBe(1);
    expect(run.out).toContain("could not add");
    expect(run.out).toContain("not valid JSON");
    expect(run.out).toContain("claude mcp add");
    expect(run.out).toContain(HOOKS_HEADING);
  });

  it("without the claude command, gives the command and the hooks, and the reason once", async () => {
    const world = await makeWorld({ claude: "no-cli" });
    await writeFile(settingsOf(world), "{ not json");
    const run = await init(world);
    expect(run.code).toBe(1);
    expect(run.out.match(/not valid JSON/g)).toHaveLength(1);
    expect(run.out).toContain("claude mcp add");
    expect(run.out).toContain(HOOKS_HEADING);
  });

  it("finishes the other steps when the old daemon cannot be shut down", async () => {
    const world = await makeWorld();
    await init(world);
    world.fake.daemonVersion = "0.0.9";
    world.fake.shutdownError = new Error("The Facta daemon did not answer within 5000 ms");
    await writeFile(world.ctx.paths.daemonInfo, JSON.stringify({ ...DAEMON_INFO, pid: 4242 }));
    await writeFile(codexOf(world), "");
    const run = await init(world);
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/^✗ daemon-refresh .*did not answer within 5000 ms/m);
    expect(run.out).toContain("Stop the running Facta daemon (pid 4242), then start a new agent session.");
    expect(run.out).toMatch(/^→ codex /m);
  });

  it("still writes the hooks and registers Codex when claude mcp add fails", async () => {
    const world = await makeWorld();
    world.fake.addFails = true;
    const run = await init(world);
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/^✗ claude-code .*could not add/m);
    expect(run.out).toContain("claude mcp add");
    expect(run.out).not.toContain(HOOKS_HEADING);
    expect(existsSync(settingsOf(world))).toBe(true);
    expect(existsSync(codexOf(world))).toBe(true);
  });

  it("shows the snippet when Codex's config cannot be edited safely, and exits 1", async () => {
    const world = await makeWorld();
    const inline = 'mcp_servers = { facta = { command = "old" } }\n';
    await writeFile(codexOf(world), inline);
    const run = await init(world);
    expect(run.code).toBe(1);
    expect(run.out).toContain("[mcp_servers.facta]");
    expect(await readFile(codexOf(world), "utf8")).toBe(inline);
  });

  it("reports absent agents with what to do by hand, and exits 0", async () => {
    const world = await makeWorld({ claude: "absent", codex: false });
    const run = await init(world);
    expect(run.code).toBe(0);
    expect(run.out).toMatch(/^- claude-code .*not installed/m);
    expect(run.out).toContain("claude mcp add");
    expect(run.out).toContain("[mcp_servers.facta]");
    expect(existsSync(join(world.userHome, ".claude"))).toBe(false);
    expect(existsSync(join(world.userHome, ".codex"))).toBe(false);
  });
});

describe("facta init and the service", () => {
  const makeWorld = useWorlds();
  const withService = (world: FakeWorld): FakeWorld => ({ ...world, ctx: { ...world.ctx, installService: true } });

  /** The same world with a newer package to run. */
  async function newer(world: FakeWorld, version: string): Promise<FakeWorld> {
    const manifest = join(world.root, "pkg", "node_modules", "@qvan-studio", "facta", "package.json");
    await writeFile(manifest, JSON.stringify({ name: "@qvan-studio/facta", version, dependencies: { a: "1" } }));
    return { ...world, ctx: { ...world.ctx, version } };
  }

  it("asks for no service with --no-service, and for one without it", async () => {
    const world = await makeWorld();
    const seen: boolean[] = [];
    const createContext: InitIo["createContext"] = ({ print, progress }, { noService }) => {
      seen.push(noService);
      return Promise.resolve({ ...world.ctx, print, progress });
    };
    await init(world, ["--yes", "--no-service"], { createContext });
    await init(world, ["--yes"], { createContext });
    expect(seen).toEqual([true, false]);
  });

  it("installs and starts the service, and does nothing the second time", async () => {
    const world = withService(await makeWorld());
    const run = await init(world);
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(run.out).toMatch(/^→ service /m);
    expect(world.fake.daemonVersion).toBe(FACTA_VERSION);
    world.fake.service.calls.length = 0;
    const again = await init(world);
    expect(again.out).not.toMatch(/^→/m);
    expect(world.fake.service.calls).toEqual([]);
  });

  it("warns and exits 0 without a user service manager", async () => {
    const world = withService(await makeWorld());
    world.fake.service.blocker = { kind: "unavailable" };
    const run = await init(world);
    expect(run.code).toBe(0);
    expect(run.out).toContain("no user service manager; the daemon will start on demand");
    expect(world.fake.service.calls).toEqual([]);
  });

  it("keeps the new version and exits 0 when the account may not have the service", async () => {
    const world = withService(await makeWorld());
    await init(world);
    world.fake.service.installed = false;
    world.fake.service.installError = new ServiceRefusedError("made-up refusal");
    const run = await init(await newer(world, "9.0.0"));
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(run.out).toMatch(/^- service +the service cannot be set up on this account: made-up refusal/m);
    expect(run.out).not.toContain("Switched current back");
    expect(await readlink(installLayout(world.ctx.paths.home).current)).toContain("9.0.0");
  });

  it("exits 1 with the log path when the daemon does not come up", async () => {
    const world = withService(await makeWorld());
    world.fake.service.broken = [FACTA_VERSION];
    const run = await init(world);
    expect(run.code).toBe(1);
    expect(run.out).toContain(world.ctx.paths.daemonLog);
    expect(run.out).not.toContain("Switched current back");
    expect(run.out).toMatch(/^→ codex /m);
  });

  it("restarts the service from a newer package", async () => {
    const world = withService(await makeWorld());
    await init(world);
    world.fake.service.calls.length = 0;
    const run = await init(await newer(world, "9.0.0"));
    expect(run.code).toBe(0);
    expect(world.fake.service.calls).toEqual(["restart"]);
    expect(world.fake.daemonVersion).toBe("9.0.0");
  });

  it("goes back to the old version when the new daemon does not come up, with its Node", async () => {
    const world = withService(await makeWorld());
    await init(world);
    world.fake.service.broken = ["9.0.0"];
    const next = await newer(world, "9.0.0");
    // The newer version would register another Node: the old one must be registered again.
    const nodePath = join(world.root, "made-up", "node");
    await mkdir(join(nodePath, ".."));
    await writeFile(nodePath, "");
    const run = await init({ ...next, ctx: { ...next.ctx, nodePath } });
    expect(run.code).toBe(1);
    expect(run.out).toContain(world.ctx.paths.daemonLog);
    expect(run.out).toContain(`Switched current back to ${FACTA_VERSION}`);
    expect(await readlink(installLayout(world.ctx.paths.home).current)).toContain(FACTA_VERSION);
    expect(world.fake.daemonVersion).toBe(FACTA_VERSION);
    const inFile = (path: string): string => JSON.stringify(path).slice(1, -1); // Windows paths are escaped
    const settings = await readFile(settingsOf(world), "utf8");
    expect(settings).toContain(inFile(world.ctx.nodePath));
    expect(settings).not.toContain(inFile(nodePath));
    const codex = parse(await readFile(codexOf(world), "utf8")) as { mcp_servers: { facta: { command: string } } };
    expect(codex.mcp_servers.facta.command).toBe(world.ctx.nodePath);
    const state = JSON.parse(await readFile(join(world.userHome, ".claude.json"), "utf8")) as { mcpServers: { facta: { command: string } } };
    expect(state.mcpServers.facta.command).toBe(world.ctx.nodePath);
  });
});
