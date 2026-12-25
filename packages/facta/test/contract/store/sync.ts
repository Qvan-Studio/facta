import { beforeEach, describe, expect, it } from "vitest";
import type { Envelope, PendingEntry, Store } from "../../../src/core/ports/index.ts";
import type { Op } from "../../../src/core/op/types.ts";
import { deviceRemove, expire, forget, hlcAt, pin, remember, resetOpBuilders, testDeviceId } from "../../support/ops.ts";
import { TEST_FINGERPRINT, unitVector } from "../../support/vectors.ts";
import { apply, useStores, type MakeStore } from "../harness.ts";

const ME = testDeviceId("dev-a");
const OTHER = testDeviceId("dev-b");

/** Made up: a store keeps headers as given, it never checks them. */
function envelopeOf(op: Op, content: Uint8Array | null = new Uint8Array([4, 5])): Envelope {
  const header = {
    v: 1 as const,
    opId: op.opId,
    hlc: op.hlc,
    deviceId: op.deviceId,
    syncGroupId: "BwcHBwcHBwcHBwcHBwcHBw",
    structureHash: "s".repeat(43),
    contentHash: "c".repeat(43),
    signature: "g".repeat(86),
  };
  return { header, structureCiphertext: new Uint8Array([1, 2, 3]), contentCiphertext: content };
}

function pendingOf(op: Op, extra: Partial<PendingEntry> = {}): PendingEntry {
  const { header } = envelopeOf(op);
  return {
    opId: op.opId,
    deviceId: op.deviceId,
    header,
    op: null,
    envelope: null,
    reason: { kind: "unknown-signer" },
    firstSeenAt: 10,
    nextAttemptAt: 20,
    ...extra,
  };
}

const outboxIds = async (store: Store, limit = 100): Promise<string[]> =>
  (await store.sync.outbox(ME, limit)).map((entry) => entry.opId);

/** Retention state (#34): queued relay deletes, content the relay says is gone, dropped bodies. */
function retentionStoreContract(makeStore: MakeStore): void {
  describe("retention state", () => {
    const open = useStores(makeStore);
    beforeEach(resetOpBuilders);

    it("never stores content in the envelope of an op whose content was dropped", async () => {
      const store = await open();
      const [dropped, sameTx] = [remember(), remember()];
      await apply(store, dropped, sameTx);
      await store.transact((tx) => tx.ops.dropBody(dropped.opId));
      await store.transact((tx) => {
        tx.sync.saveEnvelope(dropped.opId, envelopeOf(dropped));
        tx.ops.dropBody(sameTx.opId);
        tx.sync.saveEnvelope(sameTx.opId, envelopeOf(sameTx));
      });
      for (const op of [dropped, sameTx]) expect(await store.sync.envelope(op.opId)).toEqual(envelopeOf(op, null));
    });

    it("reads held ops and named values inside a transaction, its own writes included", async () => {
      const store = await open();
      const held = remember();
      const seen = await store.transact((tx) => {
        const before = [tx.sync.pending(), tx.sync.getValue("k")];
        tx.sync.putPending(pendingOf(held));
        tx.sync.setValue("k", "one");
        return [...before, tx.sync.pending(), tx.sync.getValue("k")];
      });
      expect(seen).toEqual([[], undefined, [pendingOf(held)], "one"]);
    });

    it("has a relay delete ready only once its reason is complete and its own header is on the relay", async () => {
      const store = await open();
      const [target, reason] = [remember(), remember()];
      await apply(store, target, reason);
      await store.transact((tx) => tx.sync.queueRelayDelete(target.opId, reason.opId));
      const ready = () => store.sync.relayDeletesReady(10);
      expect([await ready(), await store.sync.relayDeletesQueued()]).toEqual([[], 1]);

      await store.transact((tx) => tx.sync.setPushState([reason.opId], "complete"));
      expect(await ready()).toEqual([]); // the relay has never heard of the target
      await store.transact((tx) => tx.sync.setPushState([target.opId], "sealed"));
      expect(await ready()).toEqual([]); // sealed is still not on the relay
      await store.transact((tx) => tx.sync.setPushState([reason.opId], "headers-pushed"));
      await store.transact((tx) => tx.sync.setPushState([target.opId], "headers-pushed"));
      expect(await ready()).toEqual([]); // the reason's parts are not all there yet
      await store.transact((tx) => tx.sync.setPushState([reason.opId], "complete"));
      expect(await ready()).toEqual([target.opId]);
    });

    it("queues an op once, pages the ready ones and forgets none it marked sent", async () => {
      const store = await open();
      const [a, b, reason] = [remember(), remember(), remember()];
      await apply(store, a, b, reason);
      await store.transact((tx) => {
        tx.sync.setPushState([a.opId, b.opId, reason.opId], "complete");
        tx.sync.queueRelayDelete(a.opId, reason.opId);
        tx.sync.queueRelayDelete(b.opId, reason.opId);
      });
      expect((await store.sync.relayDeletesReady(1)).length).toBe(1);
      await store.transact((tx) => tx.sync.markRelayDeleted([a.opId, b.opId]));
      await store.transact((tx) => tx.sync.queueRelayDelete(a.opId, reason.opId));
      expect([await store.sync.relayDeletesReady(10), await store.sync.relayDeletesQueued()]).toEqual([[], 0]);
    });

    it("has an unsent delete wait for its latest reason, and never sends one again", async () => {
      const store = await open();
      const [target, old, latest] = [remember(), remember(), remember()];
      await apply(store, target, old, latest);
      await store.transact((tx) => {
        tx.sync.setPushState([target.opId, old.opId], "complete");
        tx.sync.queueRelayDelete(target.opId, old.opId);
        tx.sync.queueRelayDelete(target.opId, latest.opId);
      });
      expect([await store.sync.relayDeletesReady(10), await store.sync.relayDeletesQueued()]).toEqual([[], 1]);
      await store.transact((tx) => tx.sync.setPushState([latest.opId], "complete"));
      expect(await store.sync.relayDeletesReady(10)).toEqual([target.opId]);
      await store.transact((tx) => tx.sync.markRelayDeleted([target.opId]));
      await store.transact((tx) => tx.sync.queueRelayDelete(target.opId, old.opId));
      expect([await store.sync.relayDeletesReady(10), await store.sync.relayDeletesQueued()]).toEqual([[], 0]);
    });

    it("skips the first ready deletes when asked to", async () => {
      const store = await open();
      const [a, b, c] = [remember(), remember(), remember()];
      await apply(store, a, b, c);
      await store.transact((tx) => {
        tx.sync.setPushState([a.opId, b.opId, c.opId], "complete");
        for (const op of [a, b, c]) tx.sync.queueRelayDelete(op.opId, c.opId);
      });
      const all = await store.sync.relayDeletesReady(10);
      expect(all).toHaveLength(3);
      expect(await store.sync.relayDeletesReady(1, 1)).toEqual([all[1]]);
      expect(await store.sync.relayDeletesReady(10, 2)).toEqual([all[2]]);
    });

    it("records gone content once, keeping when it was first seen, and clears it", async () => {
      const store = await open();
      const [a, b] = [remember().opId, remember().opId];
      await store.transact((tx) => {
        tx.sync.recordContentGone(a, OTHER, 5);
        tx.sync.recordContentGone(a, OTHER, 9);
        tx.sync.recordContentGone(b, ME, 7);
      });
      expect(await store.sync.contentGone()).toEqual([
        { opId: a, deviceId: OTHER, seenAt: 5 },
        { opId: b, deviceId: ME, seenAt: 7 },
      ]);
      await store.transact((tx) => tx.sync.clearContentGone([a, b]));
      expect(await store.sync.contentGone()).toEqual([]);
    });

    it("drops the envelope's content ciphertext together with the body", async () => {
      const store = await open();
      const a = remember();
      await apply(store, a);
      await store.transact((tx) => tx.sync.saveEnvelope(a.opId, envelopeOf(a)));
      await store.transact((tx) => tx.ops.dropBody(a.opId));
      expect(await store.sync.envelope(a.opId)).toEqual(envelopeOf(a, null));
    });

    it("reads a component inside a transaction, by any of its memory ids", async () => {
      const store = await open();
      const a = remember();
      const pinned = pin(a.opId, true);
      await apply(store, a, pinned);
      expect(await store.transact((tx) => tx.ops.forComponent(a.opId).map((op) => op.opId))).toEqual([a.opId, pinned.opId]);
    });

    it("pages the components that hold an expired chain", async () => {
      const store = await open();
      const [a, b, live] = [remember(), remember(), remember()];
      await apply(store, a, b, live);
      await apply(store, expire(a.opId, Date.UTC(2027, 0, 1)), expire(b.opId, Date.UTC(2027, 0, 1)));
      const first = await store.memories.expiredComponents({ cursor: null, limit: 1 });
      const second = await store.memories.expiredComponents({ cursor: first.cursor, limit: 1 });
      expect([...first.componentIds, ...second.componentIds].sort()).toEqual([a.opId, b.opId].sort());
      expect(second.cursor).toBeNull();
    });

    it("never returns a head without content from a recall read or a head listing", async () => {
      const store = await open();
      const [kept, dropped] = [remember({ text: "pnpm kept" }), remember({ text: "pnpm dropped" })];
      await apply(store, kept, dropped);
      for (const op of [kept, dropped]) await store.vectors.set(op.opId, TEST_FINGERPRINT, unitVector({ 0: 1 }));
      await store.transact((tx) => tx.ops.dropBody(dropped.opId));
      await apply(store, pin(dropped.opId, false)); // re-reduces the component without its content
      const scopes = ["repo:acme/widgets" as const];
      const query = { vector: unitVector({ 0: 1 }), fingerprint: TEST_FINGERPRINT };
      const only = [kept.opId];
      const found = await store.memories.hybridSearch({ text: "pnpm", vector: query, scopes, k: 10 });
      expect(found.map((c) => c.id)).toEqual(only);
      expect((await store.memories.nearest(query, scopes, 10)).map((h) => h.id)).toEqual(only);
      expect((await store.memories.nearestInScope(scopes[0]!, query, 10)).map((h) => h.id)).toEqual(only);
      expect((await store.memories.contextCandidates(scopes, 10)).map((m) => m.id)).toEqual(only);
      expect((await store.memories.heads({}, { limit: 10 })).items.map((m) => m.id)).toEqual(only);
      expect((await store.memories.heads({ scopes }, { limit: 10 })).items.map((m) => m.id)).toEqual(only);
      expect((await store.memories.chain(dropped.opId)).map((m) => [m.id, m.content])).toEqual([[dropped.opId, null]]);
    });

    it("forgets nothing it is not told to: a Forget leaves the other memory searchable", async () => {
      const store = await open();
      const [a, b] = [remember({ text: "alpha" }), remember({ text: "beta" })];
      await apply(store, a, b);
      await apply(store, forget(a.opId, [a.opId]));
      expect((await store.memories.heads({}, { limit: 10 })).items.map((m) => m.id)).toEqual([b.opId]);
    });
  });
}

export function syncStoreContract(makeStore: MakeStore): void {
  retentionStoreContract(makeStore);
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
