import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createNobleCrypto } from "../../src/adapters/crypto-noble/index.ts";
import { createFakeEmbedder } from "../../src/adapters/embedder-fake/fake-embedder.ts";
import { createMemoryStore } from "../../src/adapters/memory/index.ts";
import { draftSyncIdentity } from "../../src/app/sync-identity.ts";
import { encodeHlc } from "../../src/core/hlc.ts";
import { wireDaemon, type DaemonRuntime } from "../../src/daemon/wire.ts";
import { FactaConfigSchema } from "../../src/home/config.ts";
import type { Logger } from "../../src/daemon/log.ts";
import { loadOrCreateDeviceIdentity } from "../../src/home/identity.ts";
import { factaPaths } from "../../src/home/paths.ts";
import { ensurePrivateDir } from "../../src/home/secure-fs.ts";
import { FakeClock } from "../support/fake-clock.ts";

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } };

describe("wireDaemon", () => {
  const homes: string[] = [];
  const runtimes: DaemonRuntime[] = [];
  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((r) => r.close()));
    await Promise.all(homes.splice(0).map((h) => rm(h, { recursive: true, force: true })));
  });

  const newHome = async (): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), "f-"));
    homes.push(dir);
    return dir;
  };

  async function wire(home?: string, log = silent): Promise<{ runtime: DaemonRuntime; home: string }> {
    const dir = home ?? (await newHome());
    const paths = factaPaths({ FACTA_HOME: dir });
    await ensurePrivateDir(paths.home);
    const runtime = await wireDaemon({
      paths,
      config: FactaConfigSchema.parse({}),
      log,
      overrides: { embedder: createFakeEmbedder() },
    });
    runtimes.push(runtime);
    return { runtime, home: dir };
  }

  it("round-trips remember and recall on the real SQLite store and creates the device key", async () => {
    const { runtime, home } = await wire();
    const ctx = { agent: "cli" };
    const remembered = await runtime.services.remember(ctx, { text: "Use pnpm in this repo", scope: "global", source: "manual" });
    const recalled = await runtime.services.recall(ctx, { query: "pnpm", currentScope: null });
    expect(recalled.memories.map((m) => m.id)).toContain(remembered.id);
    await expect(access(join(home, "keys", "device.json"))).resolves.toBeUndefined();
    await expect(access(join(home, "facta.db"))).resolves.toBeUndefined();
    expect(runtime.deps.device.deviceId).toHaveLength(43);
  });

  it("reports the embed backlog and drains it", async () => {
    const { runtime } = await wire();
    await runtime.services.remember({ agent: "cli" }, { text: "A fact", scope: "global", source: "manual" });
    const before = await runtime.embedBacklog();
    await runtime.services.embedPending({ limit: 32 });
    expect(await runtime.embedBacklog()).toBeLessThanOrEqual(before);
    expect(await runtime.embedBacklog()).toBe(0);
  });

  it("reports the memory counts of the SQLite store, without scopes that have nothing live", async () => {
    const { runtime } = await wire();
    const cli = { agent: "cli" };
    const kept = { text: "Use pnpm in this repo", scope: "repo:acme/widgets", source: "manual" } as const;
    await runtime.services.remember(cli, kept);
    const gone = await runtime.services.remember(cli, { text: "A fact", scope: "global", source: "manual" });
    await runtime.services.forget(cli, { id: gone.id });
    expect(await runtime.memoryCounts()).toEqual({ total: 1, byScope: [{ scope: "repo:acme/widgets", count: 1 }] });
  });

  it("keeps the same device id across restarts and seeds the clock from the op log", async () => {
    const first = await wire();
    const id = first.runtime.deps.device.deviceId;
    await first.runtime.services.remember({ agent: "cli" }, { text: "A fact", scope: "global", source: "manual" });
    const lastBefore = first.runtime.deps.clock.last();
    await first.runtime.close();
    runtimes.length = 0;
    const second = await wire(first.home);
    expect(second.runtime.deps.device.deviceId).toBe(id);
    expect(second.runtime.deps.clock.last().wallMs).toBeGreaterThanOrEqual(lastBefore.wallMs);
    expect(second.runtime.deps.clock.last().wallMs).toBeGreaterThan(0);
  });

  /** A home whose key file has sync keys but whose database never got the bootstrap ops. */
  async function interruptedBootstrap(): Promise<string> {
    const home = await newHome();
    const device = await loadOrCreateDeviceIdentity(factaPaths({ FACTA_HOME: home }));
    const crypto = createNobleCrypto({ factaHome: home });
    const clock = new FakeClock(Date.now());
    await draftSyncIdentity({ crypto, store: createMemoryStore(), clock, device }, { deviceName: "d" }).commit();
    return home;
  }

  it("re-appends the bootstrap ops on start and seeds the clock after them", async () => {
    const { runtime } = await wire(await interruptedBootstrap());
    const ops = await runtime.deps.store.ops.groupOps();
    expect(ops.map((op) => op.structure.type)).toEqual(["device-add/v1", "key-epoch/v1"]);
    expect(encodeHlc(runtime.deps.clock.last())).toBe(ops[1]?.hlc);
  });

  it("starts, and says so in the log, when the sync keys cannot be loaded", async () => {
    const home = await newHome();
    const paths = factaPaths({ FACTA_HOME: home });
    await loadOrCreateDeviceIdentity(paths);
    const file = JSON.parse(await readFile(paths.deviceKeys, "utf8")) as object;
    await writeFile(paths.deviceKeys, JSON.stringify({ ...file, epochs: "made up" }));
    const warned: string[] = [];
    const { runtime } = await wire(home, { ...silent, warn: (message: string) => void warned.push(message) });
    expect(runtime.deps.device.deviceId).toHaveLength(43);
    expect(warned).toContain("sync keys unavailable"); // an unbuilt checkout also warns about the viewer
  });
});
