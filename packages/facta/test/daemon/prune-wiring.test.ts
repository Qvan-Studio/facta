import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeEmbedder } from "../../src/adapters/embedder-fake/fake-embedder.ts";
import { startDaemon } from "../../src/daemon/daemon.ts";
import type { Logger } from "../../src/daemon/log.ts";
import { acquireDaemonLock, wireDaemon } from "../../src/daemon/wire.ts";
import { loadConfig } from "../../src/home/config.ts";
import { factaPaths, type FactaPaths } from "../../src/home/paths.ts";
import { ensureToken } from "../../src/home/token.ts";
import { FACTA_VERSION } from "../../src/ipc/version.ts";
import { FakeClock } from "../support/fake-clock.ts";

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const homes: string[] = [];

async function wired(config?: object, clock?: FakeClock): Promise<{ paths: FactaPaths; runtime: Awaited<ReturnType<typeof wireDaemon>> }> {
  const home = await mkdtemp(join(tmpdir(), "f-"));
  homes.push(home);
  const paths = factaPaths({ FACTA_HOME: home });
  if (config !== undefined) await writeFile(paths.config, JSON.stringify(config));
  const overrides = { embedder: createFakeEmbedder(), viewerAssets: new Map(), userHome: home, ...(clock === undefined ? {} : { clock }) };
  return { paths, runtime: await wireDaemon({ paths, config: await loadConfig(paths), log: silent, overrides }) };
}

describe("the daemon's prune schedule", () => {
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
  });

  it("prunes, sweeps and records the run 10 minutes after it is started", async () => {
    const { runtime } = await wired();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    runtime.pruning.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // The run reads config.json first, which fake timers do not advance.
    await vi.waitFor(async () =>
      expect(await runtime.deps.store.sync.getValue("lastPruneAt")).toEqual(expect.stringMatching(/^\d+$/)),
    );
    vi.useRealTimers();
    await runtime.close();
  });

  it.each([
    ["expires a stale memory without a relay", undefined, "expired"],
    ["expires nothing while a configured relay was never pulled", { relay: { url: "http://127.0.0.1:1" } }, "live"],
  ])("%s, also by hand", async (_name, config, status) => {
    const clock = new FakeClock(Date.UTC(2026, 0, 1), 7);
    const { runtime } = await wired(config, clock);
    const { id } = await runtime.services.remember(
      { agent: "test-agent" },
      { text: "Use pnpm in this repo", scope: "global", source: "agent" },
    );
    clock.advance(181 * 86_400_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    runtime.pruning.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    if (status === "expired") {
      await vi.waitFor(async () => expect(await runtime.deps.store.sync.getValue("lastPruneAt")).toBeDefined());
    } else {
      await runtime.services.prune({ agent: "test-agent" });
      expect(await runtime.deps.store.sync.getValue("lastPruneAt")).toBeUndefined();
    }
    expect((await runtime.deps.store.memories.get(id))?.status).toBe(status);
    vi.useRealTimers();
    await runtime.close();
  });

  it("is started by the daemon once it is listening", async () => {
    const { paths, runtime } = await wired();
    const start = vi.spyOn(runtime.pruning, "start");
    const running = await startDaemon({
      paths,
      config: await loadConfig(paths),
      runtime,
      lock: acquireDaemonLock(paths.lock),
      token: await ensureToken(paths),
      log: silent,
      daemonVersion: FACTA_VERSION,
    });
    expect(start).toHaveBeenCalledOnce();
    await running.stop("test");
  });
});
