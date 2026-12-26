import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runStatus, type StatusIo } from "../../../src/cli/commands/status.ts";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { StatusReportJson, type StatusReport } from "../../../src/cli/status-schema.ts";
import { renderStatus } from "../../../src/cli/status-text.ts";
import { FACTA_VERSION } from "../../../src/ipc/version.ts";
import { encodeFrame } from "../../../src/ipc/framing.ts";
import { resultResponse } from "../../../src/ipc/jsonrpc.ts";
import { ensureToken } from "../../../src/home/token.ts";
import { ensurePrivateDir } from "../../../src/home/secure-fs.ts";
import { FakeDaemon, type FakeOptions } from "../../helpers/fake-daemon.ts";
import { startTestDaemon, type TestDaemon } from "../../helpers/test-daemon.ts";
import { INIT_STEPS } from "../../../src/cli/init-steps/index.ts";
import { runStep, snapshot, useWorlds, type FakeWorld } from "../init-steps/context.ts";

const posix = process.platform !== "win32";

function ioFor(world: FakeWorld, out: string[], err: string[] = []): StatusIo {
  const { paths, env, userHome, platform, nodePath, service } = world.ctx;
  return {
    facts: { paths, env, userHome, platform, nodePath, service },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  };
}

async function text(world: FakeWorld): Promise<string> {
  const out: string[] = [];
  expect(await runStatus([], ioFor(world, out))).toBe(0);
  return out.join("\n");
}

/** Through `--json`, so the output is what is validated. */
async function report(world: FakeWorld): Promise<StatusReport> {
  const out: string[] = [];
  expect(await runStatus(["--json"], ioFor(world, out))).toBe(0);
  expect(out).toHaveLength(1);
  return StatusReportJson.parse(JSON.parse(out[0] as string));
}

async function initialised(world: FakeWorld): Promise<void> {
  for (const step of INIT_STEPS) await runStep(step.name, world.ctx);
}

describe("facta status", () => {
  const makeWorld = useWorlds();
  const daemons: (TestDaemon | FakeDaemon)[] = [];
  afterEach(async () => {
    await Promise.all(daemons.splice(0).map((daemon) => daemon.stop()));
  });

  async function fakeDaemon(world: FakeWorld, options: FakeOptions): Promise<FakeDaemon> {
    await ensurePrivateDir(world.ctx.paths.home);
    const token = await ensureToken(world.ctx.paths);
    const daemon = new FakeDaemon({ ...options, token, socketPath: world.ctx.paths.socket });
    await daemon.start();
    daemons.push(daemon);
    return daemon;
  }

  it("works before init, creates nothing and says how to set up", async () => {
    const world = await makeWorld();
    const before = await snapshot(world.root);
    expect(await text(world)).toContain("not set up: run npx --ignore-scripts @qvan-studio/facta init");
    expect(await report(world)).toMatchObject({
      cliVersion: FACTA_VERSION,
      setUp: false,
      daemon: { state: "not_running", pid: null },
      install: { current: null, versions: [], nodePath: null, nodePathExists: null },
      memories: null,
      agents: { claudeCode: { mcp: "not registered", hooks: "not registered" }, codex: { mcp: "not registered" } },
    });
    expect(await snapshot(world.root)).toEqual(before);
  });

  it("after init, shows the install and the agents, and the daemon as not running", async () => {
    const world = await makeWorld();
    await initialised(world);
    const before = await snapshot(world.root);
    expect(await report(world)).toMatchObject({
      setUp: true,
      daemon: { state: "not_running", log: world.ctx.paths.daemonLog },
      install: { current: FACTA_VERSION, versions: [FACTA_VERSION], nodePath: world.ctx.nodePath, nodePathExists: true },
      agents: { claudeCode: { mcp: "registered", hooks: "registered" }, codex: { mcp: "registered" } },
    });
    const shown = await text(world);
    expect(shown).toContain(`daemon       not running; log: ${world.ctx.paths.daemonLog}`);
    for (const name of ["held ops", "sync"]) expect(shown).toMatch(new RegExp(`^${name} +n/a$`, "m"));
    expect(shown).not.toContain("\u001b");
    expect(await snapshot(world.root)).toEqual(before);
  });

  it("says when a registration is outdated, missing its agent, or unreadable", async () => {
    const world = await makeWorld();
    await initialised(world);
    await writeFile(join(world.userHome, ".codex", "config.toml"), '[mcp_servers.facta]\ncommand = "old"\n');
    await writeFile(join(world.userHome, ".claude.json"), '{"mcpServers":{"facta":{"command":"old"}}}');
    await writeFile(join(world.userHome, ".claude", "settings.json"), "{ not json");
    expect((await report(world)).agents).toEqual({
      claudeCode: { mcp: "outdated", hooks: "unknown" },
      codex: { mcp: "outdated" },
    });
    const bare = await makeWorld({ claude: "absent", codex: false });
    expect((await report(bare)).agents).toEqual({
      claudeCode: { mcp: "not installed", hooks: "not installed" },
      codex: { mcp: "not installed" },
    });
  });

  it("calls hooks outdated when they run another Node", async () => {
    const world = await makeWorld();
    await initialised(world);
    const settings = join(world.userHome, ".claude", "settings.json");
    const text = await readFile(settings, "utf8");
    await writeFile(settings, text.replaceAll(JSON.stringify(world.ctx.nodePath), JSON.stringify("/old/bin/node")));
    expect((await report(world)).agents.claudeCode.hooks).toBe("outdated");
  });

  it("gives the hint when the recorded Node is gone", async () => {
    const world = await makeWorld();
    const gone = { ...world, ctx: { ...world.ctx, nodePath: join(world.root, "gone", "node") } };
    await initialised(gone);
    expect((await report(gone)).install.nodePathExists).toBe(false);
    expect(await text(gone)).toContain("node path missing: run npx --ignore-scripts @qvan-studio/facta init again");
  });

  it("shows the service's kind, state and definition", async () => {
    const world = await makeWorld();
    const definitionPath = world.ctx.service?.definitionPath() as string;
    expect((await report(world)).service).toEqual({ kind: "launchd", state: "not-installed", definitionPath });
    expect(await text(world)).toMatch(/^service +launchd not-installed$/m);
    world.fake.service.installed = true;
    expect((await report(world)).service?.state).toBe("stopped");
    expect(await text(world)).toContain(`service      launchd stopped; ${definitionPath}`);
  });

  it("says so on a platform without a service manager, and when the state cannot be read", async () => {
    const world = await makeWorld();
    const none = { ...world, ctx: { ...world.ctx, service: null } };
    expect((await report(none)).service).toEqual({ kind: "none", state: "not-installed", definitionPath: null });
    const broken = { ...world.ctx.service!, state: () => Promise.reject(new Error("made up")) };
    expect((await report({ ...world, ctx: { ...world.ctx, service: broken } })).service?.state).toBe("unavailable");
  });

  it("lists only finished versions", async () => {
    const world = await makeWorld();
    await initialised(world);
    await mkdir(installLayout(world.ctx.paths.home).versionDir("0.0.1"));
    expect((await report(world)).install.versions).toEqual([FACTA_VERSION]);
  });

  it("shows a running daemon with its memory counts", async () => {
    const world = await makeWorld();
    await ensurePrivateDir(world.ctx.paths.home);
    const daemon = await startTestDaemon({ home: world.ctx.paths.home });
    daemons.push(daemon);
    await daemon.services.remember({ agent: "cli" }, { text: "Use pnpm in this repo", scope: "global", source: "manual" });
    const running = await report(world);
    expect(running.daemon).toMatchObject({ state: "running", pid: process.pid, httpPort: daemon.httpPort, daemonVersion: FACTA_VERSION });
    expect(running.memories).toEqual({ total: 1, byScope: [{ scope: "global", count: 1 }] });
    expect(await text(world)).toMatch(/^memories +1 \(global 1\)$/m);
  });

  it("shows extraction: off, or what a running daemon reports about it", async () => {
    const off = await makeWorld();
    await ensurePrivateDir(off.ctx.paths.home);
    daemons.push(await startTestDaemon({ home: off.ctx.paths.home }));
    expect(await text(off)).toMatch(/^extraction +off$/m);
    expect((await report(off)).extraction).toBeUndefined();

    const on = await makeWorld();
    await ensurePrivateDir(on.ctx.paths.home);
    const extraction = { enabled: true, provider: "ollama" as const, transcriptRoots: [on.root] };
    daemons.push(await startTestDaemon({ home: on.ctx.paths.home, config: { extraction } }));
    expect((await report(on)).extraction).toMatchObject({ enabled: true, provider: "ollama", queued: 0, lastErrorCode: null });
    expect(await text(on)).toMatch(/^extraction +on, ollama qwen2\.5:7b-instruct; 0 queued, 0 running, 0 failed, 0 done in 30 days$/m);
    expect((await report(on)).daemon.state).toBe("running");
  });

  it("says what to do about a missing model or key", async () => {
    const world = await makeWorld();
    const base = {
      enabled: true, provider: "ollama", model: "made-up:7b", apiKeyPresent: false,
      queued: 0, running: 0, failed: 1, doneLast30Days: 0, lastErrorCode: "model_not_found",
    } as const;
    const shown = async (extraction: StatusReport["extraction"]) => renderStatus({ ...(await report(world)), extraction });
    expect(await shown(base)).toContain("last error model_not_found; run: ollama pull made-up:7b");
    expect(await shown({ ...base, lastErrorCode: "unusable_answer" })).toContain(
      "last error unusable_answer; the model's answer was not the expected JSON, or was cut off",
    );
    expect(await shown({ ...base, provider: "openai-compatible", lastErrorCode: null })).toContain(
      "API key missing: set the variable named by extraction.apiKeyEnv for the daemon",
    );
  });

  it("falls back to daemon.json when the daemon's status does not parse here", async () => {
    const world = await makeWorld();
    const older = { pid: 77, daemonVersion: "0.0.9", protocolVersion: "1.0", httpPort: 4000 };
    await fakeDaemon(world, {
      daemonVersion: "0.0.9",
      onMethod: (request, socket) => socket.write(encodeFrame(resultResponse(request.id, older))),
    });
    await writeFile(
      world.ctx.paths.daemonInfo,
      JSON.stringify({ ...older, socketPath: world.ctx.paths.socket, startedAt: "2026-12-15T10:00:00.000Z" }),
    );
    expect(await report(world)).toMatchObject({
      daemon: { state: "other_version", pid: 77, httpPort: 4000, daemonVersion: "0.0.9", embedBacklog: null },
      memories: null,
    });
    expect(await text(world)).toContain("runs another version");
  });

  it.each([{ silentHello: true }, {}])("answers within about a second when the daemon hangs (%o)", async (options) => {
    const world = await makeWorld();
    await fakeDaemon(world, options);
    const started = Date.now();
    expect((await report(world)).daemon.state).toBe("unresponsive");
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it.runIf(posix)("still answers when the token file cannot be trusted", async () => {
    const world = await makeWorld();
    await ensurePrivateDir(world.ctx.paths.home);
    await writeFile(world.ctx.paths.token, "x", { mode: 0o644 });
    const found = await report(world);
    expect(found.daemon.state).toBe("unresponsive");
    expect(found.daemon.problem).toContain("chmod 600");
  });

  it("exits 2 on an unknown flag", async () => {
    const world = await makeWorld();
    const err: string[] = [];
    expect(await runStatus(["--watch"], ioFor(world, [], err))).toBe(2);
    expect(err.join()).toContain("facta status:");
  });
});
