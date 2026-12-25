import { beforeEach, describe, expect, it } from "vitest";
import { deviceRemove, hlcAt, remember, resetOpBuilders } from "../../support/ops.ts";
import { apply, useStores, type MakeStore } from "../harness.ts";
import { ME, OTHER, envelopeOf, pendingOf, outboxIds } from "./sync-fixtures.ts";

export function syncStoreContract(makeStore: MakeStore): void {
  describe("sync state", () => {
    const open = useStores(makeStore);
    beforeEach(resetOpBuilders);

    it("round-trips an envelope, with and without a content part", async () => {
      const store = await open();
      const [a, b] = [remember(), remember()];
      await store.transact((tx) => {
        tx.sync.saveEnvelope(a.opId, envelopeOf(a));
        tx.sync.saveEnvelope(b.opId, envelopeOf(b, null));
      });
      expect(await store.sync.envelope(a.opId)).toEqual(envelopeOf(a));
      expect(await store.sync.envelope(b.opId)).toEqual(envelopeOf(b, null));
      expect(await store.sync.envelope(remember().opId)).toBeUndefined();
    });

    it("discards group ops the relay does not have, and nothing else", async () => {
      const store = await open();
      const [gone, kept] = [deviceRemove(OTHER, { at: hlcAt(1000) }), deviceRemove(ME, { at: hlcAt(2000) })];
      await apply(store, gone, kept);
      await store.transact((tx) => tx.ops.discardUnpushed([gone.opId, remember().opId]));
      expect(await store.ops.header(gone.opId)).toBeNull();
      expect((await store.ops.groupOps()).map((op) => op.opId)).toEqual([kept.opId]);
      expect(await outboxIds(store)).toEqual([kept.opId]);
    });

    it("discards a sealed op with its envelope and push state", async () => {
      const store = await open();
      const op = deviceRemove(OTHER, { at: hlcAt(1000) });
      await apply(store, op);
      await store.transact((tx) => {
        tx.sync.saveEnvelope(op.opId, envelopeOf(op));
        tx.sync.setPushState([op.opId], "sealed");
      });
      await store.transact((tx) => tx.ops.discardUnpushed([op.opId]));
      expect(await store.ops.header(op.opId)).toBeNull();
      expect(await store.sync.envelope(op.opId)).toBeUndefined();
      expect(await outboxIds(store)).toEqual([]);
    });

    it.each(["headers-pushed", "complete", "conflict"] as const)(
      "refuses to discard an op that is %s, and discards none of the call",
      async (state) => {
        const store = await open();
        const [fresh, pushed] = [deviceRemove(OTHER, { at: hlcAt(1000) }), deviceRemove(ME, { at: hlcAt(2000) })];
        await apply(store, fresh, pushed);
        await store.transact((tx) => tx.sync.setPushState([pushed.opId], state));
        await expect(store.transact((tx) => tx.ops.discardUnpushed([fresh.opId, pushed.opId]))).rejects.toThrow(
          "was pushed",
        );
        expect(await store.ops.groupOps()).toHaveLength(2);
      },
    );

    it("refuses to discard a memory op, whose rows would stay behind", async () => {
      const store = await open();
      const memory = remember();
      await apply(store, memory);
      await expect(store.transact((tx) => tx.ops.discardUnpushed([memory.opId]))).rejects.toThrow("group ops");
      expect(await store.ops.header(memory.opId)).not.toBeNull();
    });

    it("drops the content ciphertext and keeps the structure", async () => {
      const store = await open();
      const a = remember();
      await store.transact((tx) => tx.sync.saveEnvelope(a.opId, envelopeOf(a)));
      await store.transact((tx) => tx.sync.dropContentCiphertext(a.opId));
      expect(await store.sync.envelope(a.opId)).toEqual(envelopeOf(a, null));
    });

    it("lists the local device's unfinished ops in order-key order, unsealed by default", async () => {
      const store = await open();
      const late = remember({}, { at: hlcAt(3000) });
      const early = remember({}, { at: hlcAt(1000) });
      const theirs = remember({}, { at: hlcAt(2000), device: OTHER });
      const group = deviceRemove(OTHER, { at: hlcAt(2500) });
      await apply(store, late, theirs, early, group);

      const outbox = await store.sync.outbox(ME, 100);
      expect(outbox.map((e) => e.opId)).toEqual([early.opId, group.opId, late.opId]);
      expect(outbox[0]).toEqual({ opId: early.opId, op: early, state: "unsealed", envelope: null });
      expect(await outboxIds(store, 2)).toEqual([early.opId, group.opId]);
      expect(await store.sync.outboxCount(ME)).toBe(3);
    });

    it("moves an op through the push states and leaves the outbox when complete", async () => {
      const store = await open();
      const [a, b] = [remember(), remember()];
      await apply(store, a, b);
      await store.transact((tx) => {
        tx.sync.saveEnvelope(a.opId, envelopeOf(a));
        tx.sync.setPushState([a.opId], "sealed");
        tx.sync.setPushState([b.opId], "conflict");
      });
      const [first, second] = await store.sync.outbox(ME, 100);
      expect([first?.state, first?.envelope, second]).toEqual(["sealed", envelopeOf(a), undefined]);

      await store.transact((tx) => tx.sync.setPushState([a.opId, b.opId], "headers-pushed"));
      expect((await store.sync.outbox(ME, 100)).map((e) => e.state)).toEqual(["headers-pushed", "headers-pushed"]);
      expect(await store.sync.outboxCount(ME)).toBe(2);

      await store.transact((tx) => tx.sync.setPushState([a.opId], "complete"));
      expect(await outboxIds(store)).toEqual([b.opId]);
      expect(await store.sync.outboxCount(ME)).toBe(1);
    });

    it("leaves conflicts out of the outbox, so they do not use up its limit", async () => {
      const store = await open();
      const stuck = remember({}, { at: hlcAt(1000) });
      const next = remember({}, { at: hlcAt(2000) });
      await apply(store, stuck, next);
      await store.transact((tx) => tx.sync.setPushState([stuck.opId], "conflict"));
      expect(await outboxIds(store, 1)).toEqual([next.opId]);
      expect(await store.sync.outboxCount(ME)).toBe(1);
    });

    it("forgets the sealed content with the op's content, and never seals it again", async () => {
      const store = await open();
      const [sealed, later] = [remember(), remember()];
      await apply(store, sealed, later);
      await store.transact((tx) => {
        tx.sync.saveEnvelope(sealed.opId, envelopeOf(sealed));
        tx.ops.dropBody(sealed.opId);
        tx.ops.dropBody(later.opId);
      });
      await store.transact((tx) => tx.sync.saveEnvelope(later.opId, envelopeOf(later)));
      expect(await store.sync.envelope(sealed.opId)).toEqual(envelopeOf(sealed, null));
      expect(await store.sync.envelope(later.opId)).toEqual(envelopeOf(later, null));
    });

    it("upserts and removes held ops, listed by their order key", async () => {
      const store = await open();
      const late = remember({}, { at: hlcAt(2000) });
      const early = remember({}, { at: hlcAt(1000) });
      const full = pendingOf(early, {
        op: early,
        envelope: envelopeOf(early),
        reason: { kind: "awaiting-body", part: "content", attempts: 2, lastError: "missing" },
      });
      await store.transact((tx) => {
        tx.sync.putPending(pendingOf(late));
        tx.sync.putPending(pendingOf(early));
        tx.sync.putPending(full);
      });
      expect(await store.sync.pending()).toEqual([full, pendingOf(late)]);

      await store.transact((tx) => tx.sync.removePending(early.opId));
      expect(await store.sync.pending()).toEqual([pendingOf(late)]);
    });

    it("replaces the pull frontier", async () => {
      const store = await open();
      expect(await store.sync.pullFrontier()).toEqual({});
      await store.transact((tx) => tx.sync.setPullFrontier({ [ME]: hlcAt(1), [OTHER]: hlcAt(2) }));
      await store.transact((tx) => tx.sync.setPullFrontier({ [OTHER]: hlcAt(3) }));
      expect(await store.sync.pullFrontier()).toEqual({ [OTHER]: hlcAt(3) });
    });

    it("keeps the first rejection of an op and lists the newest first", async () => {
      const store = await open();
      const entry = (opId: string, at: number) => ({ opId, deviceId: OTHER, why: "bad-signature" as const, at });
      const [a, b] = [remember().opId, remember().opId];
      await store.transact((tx) => {
        tx.sync.recordRejected(entry(a, 1));
        tx.sync.recordRejected({ ...entry(a, 5), why: "conflict" });
        tx.sync.recordRejected(entry(b, 2));
      });
      expect(await store.sync.rejected(10)).toEqual([entry(b, 2), entry(a, 1)]);
      expect(await store.sync.rejected(1)).toEqual([entry(b, 2)]);
      expect(await store.sync.rejectedCount()).toBe(2);
    });

    it("says which of the given ops were rejected, however many others were", async () => {
      const store = await open();
      const [a, b, c] = [remember().opId, remember().opId, remember().opId];
      await store.transact((tx) => {
        for (const [opId, at] of [[a, 1], [b, 2]] as const) {
          tx.sync.recordRejected({ opId, deviceId: OTHER, why: "conflict", at });
        }
      });
      expect(await store.sync.rejectedAmong([a, c])).toEqual([a]);
      expect(await store.sync.rejectedAmong([c])).toEqual([]);
      expect(await store.sync.rejectedAmong([])).toEqual([]);
    });

    it("stores named values", async () => {
      const store = await open();
      expect(await store.sync.getValue("k")).toBeUndefined();
      await store.transact((tx) => tx.sync.setValue("k", "one"));
      await store.transact((tx) => tx.sync.setValue("k", "two"));
      expect(await store.sync.getValue("k")).toBe("two");
    });

    it("writes nothing when the transaction throws", async () => {
      const store = await open();
      const a = remember();
      const failed = store.transact((tx) => {
        tx.sync.saveEnvelope(a.opId, envelopeOf(a));
        tx.sync.putPending(pendingOf(a));
        tx.sync.setPullFrontier({ [ME]: hlcAt(1) });
        throw new Error("boom");
      });
      await expect(failed).rejects.toThrow("boom");
      expect(await store.sync.envelope(a.opId)).toBeUndefined();
      expect(await store.sync.pending()).toEqual([]);
      expect(await store.sync.pullFrontier()).toEqual({});
    });

    it("does not share mutable bytes with the caller", async () => {
      const store = await open();
      const a = remember();
      const bytes = new Uint8Array([9, 9]);
      await store.transact((tx) => tx.sync.saveEnvelope(a.opId, envelopeOf(a, bytes)));
      bytes[0] = 0;
      expect((await store.sync.envelope(a.opId))?.contentCiphertext).toEqual(new Uint8Array([9, 9]));
    });
  });
}
