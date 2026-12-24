import { writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { useRelays } from "../support/relay.ts";
import { enrollIn, startGroupIn, useSyncHomes, type SyncDaemon } from "../support/sync-homes.ts";

const ctx = { agent: "test-agent" };
const INTERVAL_MS = 1_000;

const remember = async ({ client }: SyncDaemon, text: string): Promise<string> =>
  (await client.call("memory.remember", { ctx, text, scope: "global", source: "manual" })).id;
const status = ({ client }: SyncDaemon, markSeen = false) => client.call("sync.status", { markSeen });
const recalled = async ({ client }: SyncDaemon, query: string): Promise<string[]> =>
  (await client.call("memory.recall", { ctx, query })).memories.map((m) => m.id);

describe("two daemons over a relay in this process", { timeout: 40_000 }, () => {
  const relays = useRelays();
  const { home, daemon } = useSyncHomes();

  async function pair(sync: object) {
    const { url } = await relays();
    const [a, b] = [await home({ relay: { url }, sync }), await home({ relay: { url }, sync })];
    await startGroupIn(a);
    await enrollIn(a, b);
    return { url, a, b };
  }

  it("auto mode: a write on A appears on B within three intervals", async () => {
    const homes = await pair({ intervalSeconds: 1 });
    const a = await daemon(homes.a);
    const b = await daemon(homes.b);
    await vi.waitFor(async () => expect((await status(a)).sync.lastPushAt).not.toBeNull(), { timeout: 10_000 });
    await vi.waitFor(async () => expect((await status(b)).sync.lastPullAt).not.toBeNull(), { timeout: 10_000 });

    const id = await remember(a, "Use pnpm in the widgets repository");
    await vi.waitFor(async () => expect(await recalled(b, "pnpm widgets")).toContain(id), {
      timeout: 3 * INTERVAL_MS,
      interval: 100,
    });
    await vi.waitFor(async () => expect((await status(a)).heads).toEqual((await status(b)).heads), { timeout: 5_000 });
    const after = await status(b);
    expect(after.sync).toMatchObject({ mode: "auto", state: "idle", relayUrl: homes.url, held: [], rejected: [] });
    expect(after.heads.count).toBe(1);
  });

  it("auto mode: a local write is pushed without waiting for the interval", async () => {
    const homes = await pair({ intervalSeconds: 3_600 });
    const a = await daemon(homes.a);
    await vi.waitFor(async () => expect((await status(a)).sync.lastPushAt).not.toBeNull(), { timeout: 10_000 });
    await remember(a, "Release notes live in the changelog");
    expect((await status(a)).sync.outbound.count).toBe(1);
    await vi.waitFor(async () => expect((await status(a)).sync.outbound.count).toBe(0), { timeout: 6_000, interval: 100 });
  });

  it("manual mode: nothing moves until asked, and a dry run applies nothing", async () => {
    const homes = await pair({ mode: "manual" });
    const a = await daemon(homes.a);
    const b = await daemon(homes.b);
    const id = await remember(a, "Deploys go through the staging gate");
    expect((await status(a)).sync).toMatchObject({ mode: "manual", state: "idle", nextAttemptAt: null, lastPushAt: null });
    expect((await status(a)).sync.outbound.items.map((item) => item.opId)).toContain(id);

    const pushed = await a.client.call("sync.push", {});
    expect(pushed).toMatchObject({ pulled: 0, rejected: 0, conflicts: 0 });
    expect(pushed.pushed).toBeGreaterThanOrEqual(1);
    const preview = await b.client.call("sync.pull", { dryRun: true });
    expect(preview.preview?.map((entry) => entry.excerpt)).toContain("Deploys go through the staging gate");
    expect(await recalled(b, "staging gate")).toEqual([]);

    expect((await b.client.call("sync.pull", {})).pulled).toBeGreaterThanOrEqual(1);
    expect(await recalled(b, "staging gate")).toContain(id);
    expect((await b.client.call("sync.run", {})).conflicts).toBe(0);
    expect((await status(a)).heads).toEqual((await status(b)).heads);
  });

  it("is off without a relay, and picks up a config written while it runs", async () => {
    const paths = await home();
    await startGroupIn(paths);
    const one = await daemon(paths);
    expect((await status(one)).sync).toMatchObject({ mode: "off", state: "off", relayUrl: null });
    for (const method of ["sync.push", "sync.run", "sync.register"] as const) {
      await expect(one.client.call(method, {})).rejects.toThrow("no relay configured; run facta init --relay <url>");
    }
    const { url } = await relays();
    await writeFile(paths.config, JSON.stringify({ relay: { url }, sync: { mode: "manual" } }));
    expect(await one.client.call("sync.register", {})).toEqual({ result: "registered" });
    expect((await status(one)).sync).toMatchObject({ mode: "manual", relayUrl: url });
  });

  it("says so when there are no sync keys, and reports an unreachable relay as offline", async () => {
    const paths = await home({ relay: { url: "http://127.0.0.1:1" }, sync: { mode: "manual" } });
    const one = await daemon(paths);
    await expect(one.client.call("sync.run", {})).rejects.toThrow("no sync keys");
    expect((await status(one)).sync.state).toBe("error");

    const keyed = await home({ relay: { url: "http://127.0.0.1:1" }, sync: { mode: "manual" } });
    await startGroupIn(keyed);
    const two = await daemon(keyed);
    await expect(two.client.call("sync.run", {})).rejects.toThrow("the relay could not be reached");
    expect((await status(two)).sync.state).toBe("offline");
  });
});
