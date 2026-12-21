import { beforeEach, describe, expect, it } from "vitest";
import type { UsageStats } from "../../../src/core/ports/index.ts";
import { forget, remember, resetOpBuilders, revise, supersede, testDeviceId } from "../../support/ops.ts";
import { OTHER_FINGERPRINT, TEST_FINGERPRINT, unitVector } from "../../support/vectors.ts";
import { apply, useStores, type MakeStore } from "../harness.ts";

const X = unitVector({ 0: 1 });
const NEVER: UsageStats = { useCount: 0, lastUsedAt: null, lastSurfacedAt: null, lastSurfacedTouchAt: null };

export function usageVectorsContract(makeStore: MakeStore): void {
  describe("usage", () => {
    const open = useStores(makeStore);
    beforeEach(resetOpBuilders);

    it("gives zeros and nulls for a known, never-used id and omits unknown ids", async () => {
      const store = await open();
      const r = remember();
      await apply(store, r);
      const unknown = "0197a000-0000-7000-8000-000000000000";

      const usage = await store.usage.usage([r.opId, unknown]);

      expect([...usage.keys()]).toEqual([r.opId]);
      expect(usage.get(r.opId)).toEqual(NEVER);
      await store.usage.recordUsage([unknown], 5);
      await store.usage.markSurfaced([unknown], 5);
      await store.usage.markSurfacedTouch([unknown], 5);
      expect((await store.usage.usage([unknown])).size).toBe(0);
    });

    it("recordUsage counts once per component per call and keeps the latest time", async () => {
      const store = await open();
      const r = remember();
      const v2 = revise(r.opId);
      await apply(store, r, v2);

      await store.usage.recordUsage([r.opId, v2.opId], 500);
      await store.usage.recordUsage([v2.opId], 300);

      const usage = await store.usage.usage([r.opId, v2.opId]);
      const expected = { ...NEVER, useCount: 2, lastUsedAt: 500 };
      expect(usage.get(r.opId)).toEqual(expected);
      expect(usage.get(v2.opId)).toEqual(expected);
    });

    it("markSurfaced changes only lastSurfacedAt and markSurfacedTouch only lastSurfacedTouchAt", async () => {
      const store = await open();
      const r = remember();
      await apply(store, r);

      await store.usage.markSurfaced([r.opId], 700);
      expect((await store.usage.usage([r.opId])).get(r.opId)).toEqual({ ...NEVER, lastSurfacedAt: 700 });
      await store.usage.markSurfacedTouch([r.opId], 800);
      expect((await store.usage.usage([r.opId])).get(r.opId)).toEqual({
        ...NEVER,
        lastSurfacedAt: 700,
        lastSurfacedTouchAt: 800,
      });
      await store.usage.markSurfaced([r.opId], 100);
      await store.usage.markSurfacedTouch([r.opId], 100);
      expect((await store.usage.usage([r.opId])).get(r.opId)).toMatchObject({
        lastSurfacedAt: 700,
        lastSurfacedTouchAt: 800,
        useCount: 0,
        lastUsedAt: null,
      });
    });

    it("survives a remote Revise: the new head has the same usage", async () => {
      const store = await open();
      const r = remember({}, { at: 1000 });
      await apply(store, r);
      await store.usage.recordUsage([r.opId], 400);
      await store.usage.markSurfaced([r.opId], 450);
      const before = (await store.usage.usage([r.opId])).get(r.opId);

      const remote = revise(r.opId, { text: "revised elsewhere" }, { at: 2000, device: testDeviceId("dev-b") });
      await apply(store, remote);

      expect(before).toMatchObject({ useCount: 1, lastUsedAt: 400, lastSurfacedAt: 450 });
      expect((await store.usage.usage([remote.opId])).get(remote.opId)).toEqual(before);
      expect((await store.usage.usage([r.opId])).get(r.opId)).toEqual(before);
    });

    it("merges usage on a Supersede: counts add up and each timestamp is the maximum", async () => {
      const store = await open();
      const a = remember({ text: "a" }, { at: 1000 });
      const b = remember({ text: "b" }, { at: 1100 });
      await apply(store, a, b);
      await store.usage.recordUsage([a.opId], 100);
      await store.usage.recordUsage([a.opId], 200);
      await store.usage.markSurfaced([a.opId], 50);
      await store.usage.recordUsage([b.opId], 300);
      await store.usage.markSurfaced([b.opId], 400);
      await store.usage.markSurfacedTouch([b.opId], 10);

      await apply(store, supersede(a.opId, b.opId, { at: 2000 }));

      const merged = { useCount: 3, lastUsedAt: 300, lastSurfacedAt: 400, lastSurfacedTouchAt: 10 };
      const usage = await store.usage.usage([a.opId, b.opId]);
      expect(usage.get(a.opId)).toEqual(merged);
      expect(usage.get(b.opId)).toEqual(merged);
      await store.usage.recordUsage([a.opId, b.opId], 999);
      expect((await store.usage.usage([a.opId])).get(a.opId)?.useCount).toBe(4);
    });
  });

  describe("vectors (embed queue)", () => {
    const open = useStores(makeStore);
    beforeEach(resetOpBuilders);

    it("lists searchable versions without a vector, in order-key order, up to the limit", async () => {
      const store = await open();
      const first = remember({ text: "first" }, { at: 1000 });
      const second = remember({ text: "second" }, { at: 2000 });
      const third = remember({ text: "third" }, { at: 3000 });
      await apply(store, third, first, second);

      expect(await store.vectors.pending(TEST_FINGERPRINT, 10)).toEqual([
        { id: first.opId, text: "first" },
        { id: second.opId, text: "second" },
        { id: third.opId, text: "third" },
      ]);
      expect((await store.vectors.pending(TEST_FINGERPRINT, 2)).map((j) => j.id)).toEqual([first.opId, second.opId]);
      expect(await store.vectors.backlog(TEST_FINGERPRINT)).toBe(3);
    });

    it("stops listing a version once its vector is stored, and lists it for a new fingerprint, and keeps both vectors", async () => {
      const store = await open();
      const r = remember({ text: "first" });
      await apply(store, r);

      expect(await store.vectors.set(r.opId, TEST_FINGERPRINT, X)).toBe("stored");
      expect(await store.vectors.pending(TEST_FINGERPRINT, 10)).toEqual([]);
      expect(await store.vectors.backlog(TEST_FINGERPRINT)).toBe(0);
      expect(await store.vectors.backlog(OTHER_FINGERPRINT)).toBe(1);
      expect((await store.vectors.pending(OTHER_FINGERPRINT, 10)).map((j) => j.id)).toEqual([r.opId]);

      expect(await store.vectors.set(r.opId, OTHER_FINGERPRINT, X)).toBe("stored");
      expect(await store.vectors.backlog(OTHER_FINGERPRINT)).toBe(0);
      // One vector per version AND fingerprint: the first stays (and keeps answering queries under
      // its fingerprint) while the new model catches up; the store retires it only after that.
      expect(await store.vectors.backlog(TEST_FINGERPRINT)).toBe(0);
      expect((await store.memories.nearest({ vector: X, fingerprint: TEST_FINGERPRINT }, ["repo:acme/widgets"], 5)).map((h) => h.id)).toEqual([r.opId]);
      expect((await store.memories.nearest({ vector: X, fingerprint: OTHER_FINGERPRINT }, ["repo:acme/widgets"], 5)).map((h) => h.id)).toEqual([r.opId]);
    });

    it("skips a version that is unknown, forgotten or no longer a head", async () => {
      const store = await open();
      const old = remember({ text: "old" }, { at: 1000 });
      const next = revise(old.opId, { text: "new" }, { at: 2000 });
      const gone = remember({ text: "gone" }, { at: 3000 });
      await apply(store, old, next, gone);
      await apply(store, forget(gone.opId, [gone.opId], { at: 4000 }));

      expect(await store.vectors.set(gone.opId, TEST_FINGERPRINT, X)).toBe("skipped");
      expect(await store.vectors.set(old.opId, TEST_FINGERPRINT, X)).toBe("skipped");
      expect(await store.vectors.set("0197a000-0000-7000-8000-000000000000", TEST_FINGERPRINT, X)).toBe("skipped");
      expect((await store.vectors.pending(TEST_FINGERPRINT, 10)).map((j) => j.id)).toEqual([next.opId]);
    });

    it("rejects a limit below 1 with RangeError", async () => {
      const store = await open();
      await expect(store.vectors.pending(TEST_FINGERPRINT, 0)).rejects.toBeInstanceOf(RangeError);
    });
  });
}
