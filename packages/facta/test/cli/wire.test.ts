import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonRefusedError } from "../../src/cli/init-steps/index.ts";
import { createInitContext } from "../../src/cli/wire.ts";
import { installLayout } from "../../src/cli/install/layout.ts";
import { removeSpawnedHome } from "../helpers/process.ts";
import { startTestDaemon, type TestDaemon } from "../helpers/test-daemon.ts";

describe("createInitContext", () => {
  const daemons: TestDaemon[] = [];
  const homes: string[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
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

  it("describes this process and the home, with no model and no daemon yet", async () => {
    const home = await emptyHome();
    const ctx = await context(home);
    expect(ctx).toMatchObject({ platform: process.platform, arch: process.arch, version: "0.1.0" });
    expect(ctx.factaEntry).toBe(installLayout(ctx.paths.home).entry);
    expect(await ctx.model.check()).toBe("missing");
    expect(await ctx.daemon.version()).toBeNull();
  });

  it("reads a running daemon's version and shuts it down", async () => {
    const daemon = await running();
    const ctx = await context(daemon.home);
    expect(await ctx.daemon.version()).toBe("0.1.0");
    await ctx.daemon.shutdown();
    await daemon.daemon.closed;
    expect(await ctx.daemon.version()).toBeNull();
  });

  it("reports a daemon of another protocol as refusing, with its pid", async () => {
    const daemon = await running({ protocolVersion: "2.0" });
    const ctx = await context(daemon.home);
    await expect(ctx.daemon.version()).rejects.toThrow(DaemonRefusedError);
    await expect(ctx.daemon.version()).rejects.toMatchObject({ pid: process.pid });
  });
});
