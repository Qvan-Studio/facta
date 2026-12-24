import { describe, expect, it } from "vitest";
import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import type { SnapshotListing, Transport } from "../../../src/core/ports/index.ts";
import { createSnapshotService } from "../../../src/app/snapshot/index.ts";
import { snapshotDeps } from "../../../src/app/sync/snapshot.ts";
import type { Replica } from "../sync/replica.ts";
import { offline, useWorld, write } from "../sync/world.ts";
import { DAY_MS, joined, produce, spyOn, statusOf, syncOver } from "./support.ts";

const HOUR_MS = 3_600_000;

/** `of`'s transport, recording every download. */
function counting(of: Replica, over: (inner: Transport) => Partial<Transport> = () => ({})) {
  const inner = of.transport;
  const downloads: string[] = [];
  const extra = over(inner);
  const get = extra.getSnapshot ?? ((id: string) => inner.getSnapshot(id));
  const spy = spyOn(inner, { ...extra, getSnapshot: (id) => (downloads.push(id), get(id)) });
  return { sync: syncOver(of, spy.transport), downloads };
}

async function cycles(of: Replica, sync: ReturnType<typeof syncOver>, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    of.clock.advance(HOUR_MS);
    await sync.syncOnce();
  }
}

describe("a snapshot already handled", () => {
  const world = useWorld();

  /** A writes, B only reads and lists two snapshots. */
  async function onlyAuthor() {
    const { a, b } = await world.pair();
    await write(a, "Use pnpm here");
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    const first = await produce(b);
    const second = await produce(b);
    return { a, b, first, second };
  }

  it("is not downloaded again, by a device that is the only author", async () => {
    const { a } = await onlyAuthor();
    const { sync, downloads } = counting(a);
    await cycles(a, sync, 8);
    expect(downloads).toHaveLength(2);
    expect(new Set(downloads).size).toBe(2);
  });

  it("is remembered by the listed id, whatever id the served blob has", async () => {
    const { a, first } = await onlyAuthor();
    const { sync, downloads } = counting(a, (inner) => ({ getSnapshot: () => inner.getSnapshot(first.snapshotId) }));
    await cycles(a, sync, 8);
    expect(downloads).toHaveLength(2);
  });

  it("is not downloaded again once rejected, unless a resync asks", async () => {
    const { a } = await onlyAuthor();
    const { sync, downloads } = counting(a, (inner) => ({
      getSnapshot: async (id) => (await inner.getSnapshot(id)).slice(1),
    }));
    await cycles(a, sync, 8);
    expect(downloads).toHaveLength(2);
    expect((await statusOf(a)).snapshot.lastRejection).toBe("schema");

    await sync.syncOnce({ resync: true });
    expect(downloads).toHaveLength(4);
  });

  it.each([
    ["manifest-signature", (s: SnapshotListing) => ({ ...s, signature: "A".repeat(86) })],
    ["wrong-group", (s: SnapshotListing) => ({ ...s, manifest: { ...s.manifest, syncGroupId: "BwcHBwcHBwcHBwcHBwcHBw" } })],
  ])("is not downloaded at all when the listing fails: %s", async (why, forge) => {
    const { a } = await onlyAuthor();
    const { sync, downloads } = counting(a, (inner) => ({
      latestSnapshots: async () => (await inner.latestSnapshots()).map(forge),
    }));
    await cycles(a, sync, 3);
    expect(downloads).toEqual([]);
    expect((await statusOf(a)).snapshot.lastRejection).toBe(why);
  });

  it("is not downloaded when its producer has been removed", async () => {
    const { a, b } = await onlyAuthor();
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    await commitOps(a.store, [buildOp({ clock: a.clock, device }, { type: "device-remove/v1", key: b.deviceId }, null)]);
    const { sync, downloads } = counting(a);
    await cycles(a, sync, 8);
    expect(downloads).toEqual([]);
    expect((await statusOf(a)).snapshot.lastRejection).toBe("producer-untrusted");
  });

  it("drops the warning about a listing that failed once one is answered", async () => {
    const { a } = await world.pair();
    await write(a, "Use pnpm here");
    await a.sync.syncOnce();
    await produce(a); // its own: nothing listed will be left to try
    a.clock.advance(95 * DAY_MS);
    let online = false;
    const { sync, downloads } = counting(a, (inner) => ({
      latestSnapshots: () => (online ? inner.latestSnapshots() : Promise.reject(offline())),
    }));
    await sync.syncOnce();
    expect((await statusOf(a)).snapshot.lastRejection).toBe("unavailable");

    online = true;
    await cycles(a, sync, 1);

    expect((await statusOf(a)).snapshot).toMatchObject({ lastRejection: null, lastRejectedAt: null });
    expect(downloads).toEqual([]);
  });

  it("drops it after a pull once the relay lists at all, whatever it lists", async () => {
    const { a } = await onlyAuthor();
    const at = a.clock.wallMs();
    const stored = JSON.stringify({ why: "unavailable", at, id: null, checkedAt: at });
    await a.store.transact((tx) => tx.sync.setValue("snapshot.lastRejection", stored));
    await createSnapshotService(snapshotDeps(a.deps())).pulled({ complete: true });
    expect((await statusOf(a)).snapshot.lastRejection).toBeNull();
  });

  it("drops it as soon as nothing listed is left to try", async () => {
    const { a } = await onlyAuthor();
    await a.sync.syncOnce(); // both produced by B, not yet looked at by A
    a.clock.advance(95 * DAY_MS);
    let online = false;
    const inner = a.transport;
    await a.store.transact((tx) => tx.sync.setValue("sync.lastPullAt", JSON.stringify(a.clock.wallMs() - 95 * DAY_MS)));
    const spy = spyOn(inner, {
      latestSnapshots: () => (online ? inner.latestSnapshots() : Promise.reject(offline())),
      getSnapshot: () => Promise.reject(new Error("unexpected download")),
    });
    const ids = (await inner.latestSnapshots()).map((s) => s.id);
    const handled = JSON.stringify(Object.fromEntries(ids.map((id) => [id, "applied"])));
    await a.store.transact((tx) => tx.sync.setValue("snapshot.handled", handled));
    const service = createSnapshotService(snapshotDeps(a.deps(spy.transport)));
    await service.maybeBootstrap();
    expect((await statusOf(a)).snapshot.lastRejection).toBe("unavailable");

    online = true;
    await service.maybeBootstrap();

    expect((await statusOf(a)).snapshot.lastRejection).toBeNull();
  });

  it("asks again about a warning checked in what is now the future", async () => {
    const { a } = await onlyAuthor();
    const later = a.clock.wallMs() + 400 * DAY_MS;
    const stored = JSON.stringify({ why: "schema", at: later, id: "made-up-id", checkedAt: later });
    await a.store.transact((tx) => tx.sync.setValue("snapshot.lastRejection", stored));
    await createSnapshotService(snapshotDeps(a.deps())).pulled({ complete: true });
    expect((await statusOf(a)).snapshot.lastRejection).toBeNull();
  });

  it("keeps the warning, dated, until the relay no longer lists the rejected one", async () => {
    const { a, b } = await onlyAuthor();
    const c = await joined(a, () => world.replica());
    const broken = counting(c, (inner) => ({ getSnapshot: async (id) => (await inner.getSnapshot(id)).slice(1) }));
    await cycles(c, broken.sync, 1);
    const rejectedAt = new Date(c.clock.wallMs()).toISOString();
    // The pull brought everything, so this device has no reason to take a snapshot again.
    await cycles(c, broken.sync, 3);
    expect(broken.downloads).toHaveLength(2);
    expect((await statusOf(c)).snapshot).toMatchObject({ lastRejection: "schema", lastRejectedAt: rejectedAt });

    await produce(b);
    await produce(b);
    await cycles(c, broken.sync, 2);

    expect((await statusOf(c)).snapshot).toMatchObject({ lastRejection: null, lastRejectedAt: null });
    expect(broken.downloads).toHaveLength(2);
  });
});
