import { describe, expect, it } from "vitest";
import { snapshotDeps } from "../../../src/app/sync/snapshot.ts";
import { createSnapshotService } from "../../../src/app/snapshot/index.ts";
import { TransportError, type Transport } from "../../../src/core/ports/index.ts";
import type { Replica } from "../sync/replica.ts";
import { useWorld, write } from "../sync/world.ts";
import { DAY_MS, digest, joined, produce, spyOn, statusOf, syncOver } from "./support.ts";

const serverError = () => Promise.reject(new TransportError("server", "made up failure", 500));

/** `of`'s transport with every download failing, and how many were tried. */
function failingDownloads(of: Replica, over: Partial<Transport> = {}) {
  const tried: string[] = [];
  const spy = spyOn(of.transport, { getSnapshot: (id) => (tried.push(id), serverError()), ...over });
  return { transport: spy.transport, tried };
}

describe("a snapshot that cannot be downloaded", () => {
  const world = useWorld();

  async function twoListed(count = 2) {
    const { a, b } = await world.pair();
    await write(a, "Use pnpm here");
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    for (let made = 0; made < count; made += 1) await produce(b);
    return { a, b };
  }

  it("is passed over: the other one is tried, then the push and the pull run", async () => {
    const { a } = await twoListed();
    const c = await joined(a, () => world.replica());
    await write(c, "Tabs, not spaces");
    const { transport, tried } = failingDownloads(c);

    await syncOver(c, transport).syncOnce();
    await a.sync.syncOnce();

    expect(new Set(tried).size).toBe(2);
    expect(await c.store.sync.outboxCount(c.deviceId)).toBe(0);
    expect(await digest(c)).toBe(await digest(a));
    const { snapshot } = await statusOf(c);
    expect(snapshot.lastRejection).toBe("unavailable");
    expect(snapshot.lastRejectedAt).not.toBeNull();
  });

  it("is given up after a bounded number of cycles by a device that is the only author", async () => {
    const { a } = await twoListed();
    const { transport, tried } = failingDownloads(a);
    const sync = syncOver(a, transport);
    for (let day = 0; day < 12; day += 1) {
      await write(a, `Made-up note ${day}`);
      a.clock.advance(DAY_MS);
      await sync.syncOnce();
      expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
    }
    expect(tried.length).toBeGreaterThan(2);
    expect(tried.length).toBeLessThanOrEqual(10);
    expect((await statusOf(a)).snapshot.lastRejection).toBe("unavailable");
  });

  it.each(["offline", "rate-limited", "server"] as const)("keeps a resync through many cycles whose listing fails: %s", async (kind) => {
    const { a, b } = await twoListed();
    await write(a, "Ship on Mondays");
    await a.sync.syncOnce();
    const broken = spyOn(b.transport, { latestSnapshots: () => Promise.reject(new TransportError(kind, "made up")) });
    const sync = syncOver(b, broken.transport);
    await sync.syncOnce({ resync: true });
    for (let cycle = 0; cycle < 8; cycle += 1) await sync.syncOnce();

    await b.sync.syncOnce();

    expect((await statusOf(b)).snapshot.lastBootstrapAt).not.toBeNull();
  });

  it.each(["offline", "rate-limited"] as const)("is never given up over downloads that fail as %s", async (kind) => {
    const { a } = await twoListed(1); // one: giving it up would leave nothing to take
    const c = await joined(a, () => world.replica());
    const down = () => Promise.reject(new TransportError(kind, "made up"));
    const inner = c.transport;
    const noBlob = createSnapshotService(snapshotDeps(c.deps(spyOn(inner, { getSnapshot: down }).transport)));
    const noBody = createSnapshotService(snapshotDeps(c.deps(spyOn(inner, { getBody: down }).transport)));
    for (let cycle = 0; cycle < 8; cycle += 1) await noBlob.maybeBootstrap();
    for (let cycle = 0; cycle < 8; cycle += 1) await noBody.maybeBootstrap();

    await createSnapshotService(snapshotDeps(c.deps())).maybeBootstrap();

    expect((await statusOf(c)).snapshot.lastBootstrapAt).not.toBeNull();
  });

  it("is tried again on a later cycle when a resync asked for it", async () => {
    const { a, b } = await twoListed();
    await write(a, "Ship on Mondays");
    await a.sync.syncOnce();
    const broken = spyOn(b.transport, { latestSnapshots: serverError });
    await syncOver(b, broken.transport).syncOnce({ resync: true });
    expect((await statusOf(b)).snapshot).toMatchObject({ lastRejection: "unavailable", lastBootstrapAt: null });

    await b.sync.syncOnce();

    const { snapshot } = await statusOf(b);
    expect(snapshot).toMatchObject({ lastRejection: null, lastRejectedAt: null });
    expect(snapshot.lastBootstrapAt).not.toBeNull();
  });

  it("is tried again when it could not even be listed after a long gap", async () => {
    const { a, b } = await twoListed();
    await write(a, "Ship on Mondays");
    await a.sync.syncOnce();
    await produce(a);
    b.clock.advance(91 * DAY_MS);
    const broken = spyOn(b.transport, { latestSnapshots: serverError });
    await syncOver(b, broken.transport).syncOnce();
    expect((await statusOf(b)).snapshot).toMatchObject({ lastRejection: "unavailable", lastBootstrapAt: null });

    // The pull succeeded, so the gap is over: only the remembered attempt brings the snapshot back.
    await b.sync.syncOnce();
    expect((await statusOf(b)).snapshot.lastBootstrapAt).not.toBeNull();
  });
});

describe("a bootstrap that the relay cuts off", () => {
  const world = useWorld();

  it("keeps the finished prefix, stops the other fetches and does not throw", async () => {
    const { a } = await world.pair();
    for (let i = 0; i < 40; i += 1) await write(a, `Made-up note ${i}`);
    await a.sync.syncOnce();
    const c = await joined(a, () => world.replica());
    await produce(a);
    const inner = c.transport;
    let calls = 0;
    const spy = spyOn(inner, {
      getBody: (id, part) => ((calls += 1) > 5 ? serverError() : inner.getBody(id, part)),
    });

    await createSnapshotService(snapshotDeps(c.deps(spy.transport))).maybeBootstrap();

    expect((await c.store.memories.heads({}, { limit: 100 })).items).toHaveLength(5);
    expect(calls).toBeLessThanOrEqual(5 + 8);
    expect((await statusOf(c)).snapshot).toMatchObject({ lastRejection: "incomplete", lastBootstrapAt: null });
  });
});
