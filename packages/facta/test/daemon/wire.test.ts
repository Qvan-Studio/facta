import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFakeEmbedder } from "../../src/adapters/embedder-fake/fake-embedder.ts";
import { wireDaemon, type DaemonRuntime } from "../../src/daemon/wire.ts";
import { FactaConfigSchema } from "../../src/home/config.ts";
import { factaPaths } from "../../src/home/paths.ts";
import { ensurePrivateDir } from "../../src/home/secure-fs.ts";

const silent = { debug() {}, info() {}, warn() {}, error() {}, child() { return silent; } };

describe("wireDaemon", () => {
  const homes: string[] = [];
  const runtimes: DaemonRuntime[] = [];
  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((r) => r.close()));
    await Promise.all(homes.splice(0).map((h) => rm(h, { recursive: true, force: true })));
  });

  async function wire(home?: string): Promise<{ runtime: DaemonRuntime; home: string }> {
    const dir = home ?? (await mkdtemp(join(tmpdir(), "f-")));
    if (home === undefined) homes.push(dir);
    const paths = factaPaths({ FACTA_HOME: dir });
    await ensurePrivateDir(paths.home);
    const runtime = await wireDaemon({
      paths,
      config: FactaConfigSchema.parse({}),
      log: silent,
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
});
