import { describe, expect, it } from "vitest";
import { TransportError } from "../../../src/core/ports/index.ts";
import { CTX, heads, type Replica } from "../sync/replica.ts";
import { useWorld, write } from "../sync/world.ts";
import { DAY_MS, digest, produce, spyOn, statusOf, syncOver } from "./support.ts";

const idOf = async (on: Replica, text: string) =>
  (await on.store.memories.heads({}, { limit: 50 })).items.find((m) => m.content?.text === text)!.id;

describe("a device back after 120 days", () => {
  const world = useWorld();

  async function gap() {
    const { a, b } = await world.pair();
    const shared = await write(a, "Deploy on Fridays");
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    // B goes offline with two unpushed ops.
    await b.memory.update(CTX, { id: shared, text: "Deploy on Mondays", source: "manual" });
    const revise = await idOf(b, "Deploy on Mondays");
    const kept = await write(b, "Prefer small commits");
    a.clock.advance(10 * DAY_MS);
    await a.memory.forget(CTX, { id: shared });
    a.clock.advance(90 * DAY_MS);
    await a.sync.syncOnce();
    await produce(a);
    b.clock.advance(120 * DAY_MS);
    a.clock.advance(21 * DAY_MS);
    return { a, b, revise, kept };
  }

  it("takes the snapshot, keeps and pushes its ops, and lists the one on the forgotten chain", async () => {
    const { a, b, revise, kept } = await gap();
    const inner = b.transport;
    let downloads = 0;
    const spy = spyOn(inner, { getSnapshot: (id) => ((downloads += 1), inner.getSnapshot(id)) });
    await syncOver(b, spy.transport).syncOnce();
    await a.sync.syncOnce();

    expect(downloads).toBe(1);
    expect(await b.store.sync.outboxCount(b.deviceId)).toBe(0);
    expect((await heads(a)).map((h) => h.id)).toEqual([kept]);
    expect(await digest(b)).toBe(await digest(a));

    const status = await statusOf(b, true);
    expect(status.ignoredAfterResync).toEqual([
      expect.objectContaining({ opId: revise, type: "revise/v1", excerpt: "Deploy on Mondays", forgottenBy: "test laptop", seen: false }),
    ]);
    expect(status.totals.ignoredAfterResync).toBe(1);
    expect((await statusOf(b)).ignoredAfterResync.map((e) => e.seen)).toEqual([true]);
  });

  it("still lists it when the user pushes before pulling", async () => {
    const { b, revise } = await gap();
    await b.sync.push();
    expect(await b.store.sync.outboxCount(b.deviceId)).toBe(0);
    await b.sync.pull();
    expect((await statusOf(b)).ignoredAfterResync.map((e) => e.opId)).toEqual([revise]);
  });

  it("lists it after a long gap although nobody made a snapshot meanwhile", async () => {
    const { a, b } = await world.pair();
    const shared = await write(a, "Deploy on Fridays");
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    await b.memory.update(CTX, { id: shared, text: "Deploy on Mondays", source: "manual" });
    await a.memory.forget(CTX, { id: shared });
    await a.sync.push();
    b.clock.advance(91 * DAY_MS);
    await b.sync.syncOnce();
    expect((await statusOf(b)).ignoredAfterResync.map((e) => e.excerpt)).toEqual(["Deploy on Mondays"]);
  });

  it("does the same on a resync asked for by hand, however recent the last pull", async () => {
    const { a, b } = await world.pair();
    const shared = await write(a, "Deploy on Fridays");
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    await b.memory.update(CTX, { id: shared, text: "Deploy on Mondays", source: "manual" });
    await a.memory.forget(CTX, { id: shared });
    await a.sync.syncOnce();
    await produce(a);
    await b.sync.syncOnce({ resync: true });
    expect((await statusOf(b)).ignoredAfterResync.map((e) => e.excerpt)).toEqual(["Deploy on Mondays"]);
    expect((await statusOf(b)).snapshot.lastBootstrapAt).not.toBeNull();
  });

  it("finishes at the next cycle when the relay drops out half way", async () => {
    const { a, b } = await world.pair();
    await write(a, "Deploy on Fridays");
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    await write(a, "Prefer small commits");
    await a.sync.syncOnce();
    await produce(a);
    const inner = b.transport;
    const broken = spyOn(inner, { getBody: () => Promise.reject(new TransportError("offline", "made up outage")) });
    await expect(syncOver(b, broken.transport).syncOnce({ resync: true })).rejects.toThrow("made up outage");
    expect((await statusOf(b)).snapshot.lastBootstrapAt).toBeNull();
    await b.sync.syncOnce();
    expect((await statusOf(b)).snapshot.lastBootstrapAt).not.toBeNull();
  });

  it("does not list what this device's own Forget made the reducer ignore", async () => {
    const { a, b } = await world.pair();
    const shared = await write(a, "Deploy on Fridays");
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    await b.memory.pin(CTX, { id: shared, value: true });
    await b.memory.forget(CTX, { id: shared });
    await b.sync.syncOnce({ resync: true });
    expect((await statusOf(b)).ignoredAfterResync).toEqual([]);
  });

  it("lists nothing for an ordinary cycle", async () => {
    const { a, b } = await world.pair();
    const shared = await write(a, "Deploy on Fridays");
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    await b.memory.update(CTX, { id: shared, text: "Deploy on Mondays", source: "manual" });
    await a.memory.forget(CTX, { id: shared });
    await a.sync.syncOnce();
    await produce(a);
    await b.sync.syncOnce();
    expect((await statusOf(b)).ignoredAfterResync).toEqual([]);
  });

  /** B holds an unpushed Revise of a chain that A has forgotten and snapshotted since. */
  async function forgottenMeanwhile() {
    const { a, b } = await world.pair();
    const shared = await write(a, "Deploy on Fridays");
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    await b.memory.update(CTX, { id: shared, text: "Deploy on Mondays", source: "manual" });
    await a.memory.forget(CTX, { id: shared });
    await a.sync.syncOnce();
    await produce(a);
    return { a, b };
  }

  it("lists it for a resync asked for without any gap, though the push goes first", async () => {
    const { b } = await forgottenMeanwhile();
    await b.sync.syncOnce({ resync: true });
    expect((await statusOf(b)).ignoredAfterResync.map((e) => e.type)).toEqual(["revise/v1"]);
  });

  it("lists it when a bootstrap left over from an earlier cycle is finished", async () => {
    const { b } = await forgottenMeanwhile();
    const run = JSON.stringify({ forced: true, attempts: 0 });
    await b.store.transact((tx) => tx.sync.setValue("snapshot.applying", run));
    await b.sync.syncOnce();
    expect((await statusOf(b)).ignoredAfterResync.map((e) => e.type)).toEqual(["revise/v1"]);
  });

  /** A pull that the relay ends without its last page: it promises more and sends nothing. */
  const cutShort = (of: Replica) =>
    spyOn(of.transport, { pullHeaders: async () => ({ headers: [], more: true }) }).transport;

  it("is not settled by a pull that never reached the last page", async () => {
    const { b } = await forgottenMeanwhile();
    b.clock.advance(1000);
    const before = await b.store.sync.getValue("sync.lastPullAt");
    await syncOver(b, cutShort(b)).syncOnce({ resync: true });
    expect(await b.store.sync.getValue("sync.lastPullAt")).toBe(before);
    expect(await b.store.sync.getValue("snapshot.resyncCandidates")).toContain("revise/v1");

    await b.sync.syncOnce();
    expect((await statusOf(b)).ignoredAfterResync.map((e) => e.type)).toEqual(["revise/v1"]);
  });

  it("keeps a candidate while the Forget of its chain is held", async () => {
    const { a, b } = await world.pair();
    const shared = await write(a, "Deploy on Fridays");
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    await b.memory.update(CTX, { id: shared, text: "Deploy on Mondays", source: "manual" });
    // A's clock runs an hour ahead of B's, so B holds its Forget.
    a.clock.advance(3_600_000);
    await a.memory.forget(CTX, { id: shared });
    await a.sync.syncOnce();
    await b.sync.syncOnce({ resync: true });
    expect((await b.store.sync.pending()).map((e) => e.reason.kind)).toContain("clock-ahead");
    expect((await statusOf(b)).ignoredAfterResync).toEqual([]);

    b.clock.advance(3_600_000);
    await b.sync.syncOnce();

    expect((await statusOf(b)).ignoredAfterResync.map((e) => e.excerpt)).toEqual(["Deploy on Mondays"]);
  });
});
