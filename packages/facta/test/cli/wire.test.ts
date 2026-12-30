import { mkdtemp, realpath } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DAEMON_PROBE_MS } from "../../src/cli/daemon-probe.ts";
import { DaemonRefusedError } from "../../src/cli/init-steps/index.ts";
import { createServiceFor } from "../../src/cli/service-access.ts";
import { createInitContext } from "../../src/cli/wire.ts";
import { installLayout } from "../../src/cli/install/layout.ts";
import { isSelfContained, stableNodePath } from "../../src/cli/install/node-path.ts";
import { nodeIn } from "../../src/home/install-paths.ts";
import { writeDaemonInfo } from "../../src/home/daemon-info.ts";
import { factaPaths } from "../../src/home/paths.ts";
import { ensureToken } from "../../src/home/token.ts";
import { encodeFrame } from "../../src/ipc/framing.ts";
import { resultResponse } from "../../src/ipc/jsonrpc.ts";
import { FACTA_VERSION } from "../../src/ipc/version.ts";
import { FakeDaemon, type FakeOptions } from "../helpers/fake-daemon.ts";
import { removeSpawnedHome } from "../helpers/process.ts";
import { startTestDaemon, type TestDaemon } from "../helpers/test-daemon.ts";

describe("createInitContext", () => {
  const daemons: TestDaemon[] = [];
  const homes: string[] = [];
  const fakes: FakeDaemon[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(fakes.splice(0).map((fake) => fake.stop()));
    await Promise.all(daemons.splice(0).map((daemon) => daemon.stop()));
    await Promise.all(homes.splice(0).map(removeSpawnedHome));
  });

  async function context(home: string) {
    vi.stubEnv("FACTA_HOME", home);
    return createInitContext({ print: () => undefined, progress: null });
  }

  async function emptyHome(): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), "f-"));
    homes.push(home);
    return home;
  }

  async function running(options: Parameters<typeof startTestDaemon>[0] = {}): Promise<TestDaemon> {
    const daemon = await startTestDaemon(options);
    daemons.push(daemon);
    return daemon;
  }

  const DAEMON_INFO = {
    pid: process.pid,
    httpPort: null,
    protocolVersion: "1.0",
    daemonVersion: "0.0.9",
    socketPath: "/tmp/made-up.sock",
    startedAt: "2026-12-15T10:00:00.000Z",
  };

  /** A daemon on the home's socket that is slow to answer, or never does. */
  async function busy(options: FakeOptions) {
    const home = await emptyHome();
    const ctx = await context(home);
    const token = await ensureToken(ctx.paths);
    const daemon = new FakeDaemon({ ...options, token, socketPath: ctx.paths.socket });
    await daemon.start();
    fakes.push(daemon);
    return { ctx, daemon };
  }

  it("takes a busy daemon's version from daemon.json", async () => {
    const { ctx } = await busy({ silentHello: true });
    await writeDaemonInfo(ctx.paths, DAEMON_INFO);
    expect(await ctx.daemon.version()).toBe("0.0.9");
  });

  it("reports a busy daemon as refusing when there is no daemon.json", async () => {
    const { ctx } = await busy({ silentHello: true });
    const version = ctx.daemon.version();
    await expect(version).rejects.toThrow(DaemonRefusedError);
    await expect(version).rejects.toMatchObject({ pid: null });
  });

  it("waits longer than the probe for a busy daemon to take a shutdown", async () => {
    const { ctx, daemon } = await busy({
      helloDelayMs: DAEMON_PROBE_MS + 500,
      onMethod: (request, socket) => socket.write(encodeFrame(resultResponse(request.id, { ok: true }))),
    });
    await ctx.daemon.shutdown();
    expect(daemon.received.map((r) => r.method)).toEqual(["hello", "authenticate", "daemon.shutdown"]);
  });

  it("describes this process and the home, with no model and no daemon yet", async () => {
    const home = await emptyHome();
    const ctx = await context(home);
    expect(ctx).toMatchObject({ platform: process.platform, arch: process.arch, version: FACTA_VERSION });
    expect(ctx.factaEntry).toBe(installLayout(ctx.paths.home).entry);
    expect(await ctx.model.check()).toBe("missing");
    expect(await ctx.daemon.version()).toBeNull();
  });

  it("installs no service with --no-service, and says that it was asked", async () => {
    await context(await emptyHome());
    const ctx = await createInitContext({ print: () => undefined, progress: null }, { noService: true });
    expect(ctx).toMatchObject({ installService: false, noService: true });
  });

  // Which branch runs depends on how the Node running the tests was built.
  it("copies the running Node when it can be copied, and keeps it with --system-node", async () => {
    const ctx = await context(await emptyHome());
    const running = await stableNodePath(process.execPath, realpath);
    const copied = isSelfContained({ ...process.config.variables });
    expect(ctx.nodeCopyFrom).toBe(copied ? await realpath(process.execPath) : null);
    expect(ctx.nodePath).toBe(copied ? nodeIn(installLayout(ctx.paths.home).current) : running);

    const system = await createInitContext({ print: () => undefined, progress: null }, { systemNode: true });
    expect(system).toMatchObject({ nodeCopyFrom: null, nodePath: running });
  });

  it("reads a running daemon's version and shuts it down", async () => {
    const daemon = await running();
    const ctx = await context(daemon.home);
    expect(await ctx.daemon.version()).toBe(FACTA_VERSION);
    await ctx.daemon.shutdown();
    await daemon.daemon.closed;
    expect(await ctx.daemon.version()).toBeNull();
  });

  it("refuses a shutdown of such a daemon without passing its advice on", async () => {
    const daemon = await running({ protocolVersion: "2.0" });
    const ctx = await context(daemon.home);
    await expect(ctx.daemon.shutdown()).rejects.toThrow(DaemonRefusedError);
    await expect(ctx.daemon.shutdown()).rejects.not.toThrow("facta upgrade");
  });

  it("reports a daemon of another protocol as refusing, with its pid", async () => {
    const daemon = await running({ protocolVersion: "2.0" });
    const ctx = await context(daemon.home);
    await expect(ctx.daemon.version()).rejects.toThrow(DaemonRefusedError);
    await expect(ctx.daemon.version()).rejects.toMatchObject({ pid: process.pid });
  });
});

// A container may run a uid without a passwd entry: `init` must still go on there.
describe("createServiceFor without a user record", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  it("still builds a manager", () => {
    vi.spyOn(os, "userInfo").mockImplementation(() => {
      throw new Error("uv_os_get_passwd returned ENOENT");
    });
    syncBuiltinESMExports();
    expect(() => createServiceFor(factaPaths({ FACTA_HOME: join(os.tmpdir(), "f-none") }))).not.toThrow();
  });
});
