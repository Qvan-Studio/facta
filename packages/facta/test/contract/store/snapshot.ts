import { beforeEach, describe, expect, it } from "vitest";
import type { Envelope, IgnoredAfterResync, Store } from "../../../src/core/ports/index.ts";
import type { MemoryStructure, Op } from "../../../src/core/op/types.ts";
import { deviceAdd, hlcAt, remember, resetOpBuilders, testDeviceId } from "../../support/ops.ts";
import { apply, useStores, type MakeStore } from "../harness.ts";

const ME = testDeviceId("dev-a");
const OTHER = testDeviceId("dev-b");

/** Made up: a store keeps headers as given, it never checks them. */
const envelopeOf = (op: Op): Envelope => ({
  header: {
    v: 1,
    opId: op.opId,
    hlc: op.hlc,
    deviceId: op.deviceId,
    syncGroupId: "BwcHBwcHBwcHBwcHBwcHBw",
    structureHash: "s".repeat(43),
    contentHash: "c".repeat(43),
    signature: "g".repeat(86),
  },
  structureCiphertext: new Uint8Array([1, 2, 3]),
  contentCiphertext: null,
});

const onRelay = (store: Store, ...ops: readonly Op[]) =>
  store.transact((tx) => {
    for (const op of ops) tx.sync.saveEnvelope(op.opId, envelopeOf(op));
    tx.sync.setPushState(
      ops.map((op) => op.opId),
      "complete",
    );
  });

const entry = (opId: string, recordedAt: number): IgnoredAfterResync => ({
  opId,
  opType: "revise/v1",
  excerpt: "made up",
  forgetOpId: "0194f7c2-0000-7000-8000-00000000000f",
  forgottenBy: OTHER,
  forgottenAt: hlcAt(recordedAt),
  recordedAt,
});

export function snapshotStoreContract(makeStore: MakeStore): void {
  describe("snapshot reads", () => {
    const open = useStores(makeStore);
    beforeEach(resetOpBuilders);

    it("pages the applied ops that are on the relay, in order-key order", async () => {
      const store = await open();
      const late = remember({}, { at: hlcAt(3000) });
      const early = remember({}, { at: hlcAt(1000), device: OTHER });
      const middle = remember({}, { at: hlcAt(2000) });
      const unsent = remember({}, { at: hlcAt(2500) });
      const sealed = remember({}, { at: hlcAt(2600) });
      await apply(store, late, early, middle, unsent, sealed);
      await onRelay(store, late, early, middle);
      await store.transact((tx) => {
        tx.sync.saveEnvelope(sealed.opId, envelopeOf(sealed));
        tx.sync.setPushState([sealed.opId], "headers-pushed");
      });

      const first = await store.sync.snapshotEnvelopes(null, 2);
      expect(first.map((e) => e.op)).toEqual([early, middle]);
      expect(first[0]?.envelope).toEqual(envelopeOf(early));
      const rest = await store.sync.snapshotEnvelopes(first[1]!.op, 2);
      expect(rest.map((e) => e.op.opId)).toEqual([late.opId]);
      expect(await store.sync.snapshotStats()).toEqual({ count: 3, firstHlc: early.hlc });
    });

    it("has no first op and counts nothing when empty", async () => {
      const store = await open();
      expect(await store.sync.snapshotStats()).toEqual({ count: 0, firstHlc: null });
      expect(await store.sync.snapshotEnvelopes(null, 10)).toEqual([]);
    });

    it("says whether others wrote anything but device-trust ops", async () => {
      const store = await open();
      await apply(store, remember(), deviceAdd(OTHER, { device: OTHER }));
      expect(await store.sync.hasForeignOps(ME)).toBe(false);
      await apply(store, remember({}, { device: OTHER }));
      expect(await store.sync.hasForeignOps(ME)).toBe(true);
    });

    it("keeps the first record of an ignored op and lists the newest first", async () => {
      const store = await open();
      const [a, b] = [remember().opId, remember().opId];
      expect(await store.sync.ignoredAfterResync(10)).toEqual([]);
      await store.transact((tx) => {
        tx.sync.recordIgnoredAfterResync(entry(a, 1));
        tx.sync.recordIgnoredAfterResync({ ...entry(a, 9), excerpt: "later" });
        tx.sync.recordIgnoredAfterResync(entry(b, 2));
      });
      expect(await store.sync.ignoredAfterResync(10)).toEqual([entry(b, 2), entry(a, 1)]);
      expect(await store.sync.ignoredAfterResync(1)).toEqual([entry(b, 2)]);
      expect(await store.sync.ignoredAfterResyncCount()).toBe(2);
    });
  });

  describe("bodies that were never fetched", () => {
    const open = useStores(makeStore);
    beforeEach(resetOpBuilders);

    const bare = (): Op<MemoryStructure> => ({ ...remember({ text: "made up" }), content: null });

    it("lists live heads stored without content, not ones whose body was dropped", async () => {
      const store = await open();
      const [never, dropped, whole] = [bare(), bare(), remember()];
      await apply(store, never, dropped, whole);
      await store.transact((tx) => tx.ops.dropBody(dropped.opId));
      expect(await store.memories.unfetchedHeads()).toEqual([never.opId]);
    });

    it("fills such a body once, and never one that was dropped", async () => {
      const store = await open();
      const full = remember({ text: "made up, fetched later" });
      const dropped = remember();
      await apply(store, { ...full, content: null }, dropped);
      await store.transact((tx) => tx.ops.dropBody(dropped.opId));

      const restored = await store.transact((tx) => [
        tx.ops.restoreBody(full),
        tx.ops.restoreBody(full),
        tx.ops.restoreBody(dropped),
        tx.ops.restoreBody(remember()),
      ]);

      expect(restored).toEqual([true, false, false, false]);
      expect(await store.ops.forComponent(full.opId)).toEqual([full]);
      expect((await store.ops.header(full.opId))?.contentDropped).toBe(false);
      expect((await store.ops.header(dropped.opId))?.contentDropped).toBe(true);
    });
  });
}
