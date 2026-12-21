import { beforeEach, describe, expect, it } from "vitest";
import { expire, forget, pin, remember, resetOpBuilders, revise } from "../../support/ops.ts";
import { OTHER_FINGERPRINT, TEST_FINGERPRINT, unitVector } from "../../support/vectors.ts";
import { apply, useStores, type MakeStore } from "../harness.ts";

const REPO = "repo:acme/widgets" as const;
const OTHER_REPO = "repo:acme/gadgets" as const;
const X = unitVector({ 0: 1 });
const nearX = unitVector({ 0: 0.9, 1: 0.1 });
const farFromX = unitVector({ 5: 1 });
const queryOf = (vector: Float32Array, fingerprint = TEST_FINGERPRINT) => ({ vector, fingerprint });

export function searchContract(makeStore: MakeStore): void {
  describe("search", () => {
    const open = useStores(makeStore);
    beforeEach(resetOpBuilders);

    describe("hybridSearch", () => {
      it("gives a keyword hit a text rank and returns nothing for a non-matching memory", async () => {
        const store = await open();
        const hit = remember({ text: "Use pnpm in this repo", tags: ["tooling"] }, { at: 1000 });
        const miss = remember({ text: "Deploy with docker" }, { at: 1100 });
        await apply(store, hit, miss);

        const result = await store.memories.hybridSearch({ text: "PNPM", vector: null, scopes: [REPO], k: 10 });

        expect(result).toEqual([
          {
            id: hit.opId,
            scope: REPO,
            pinned: false,
            createdAt: 1000,
            textRank: 1,
            vectorRank: null,
            vectorSimilarity: null,
          },
        ]);
        const byTag = await store.memories.hybridSearch({ text: "tooling", vector: null, scopes: [REPO], k: 10 });
        expect(byTag.map((c) => c.id)).toEqual([hit.opId]);
      });

      it("ranks an identical vector first with similarity of at least 0.999", async () => {
        const store = await open();
        const a = remember({ text: "alpha" }, { at: 1000 });
        const b = remember({ text: "beta" }, { at: 1100 });
        const c = remember({ text: "gamma" }, { at: 1200 });
        await apply(store, a, b, c);
        await store.vectors.set(a.opId, TEST_FINGERPRINT, X);
        await store.vectors.set(b.opId, TEST_FINGERPRINT, nearX);
        await store.vectors.set(c.opId, TEST_FINGERPRINT, farFromX);

        const result = await store.memories.hybridSearch({ text: "", vector: queryOf(X), scopes: [REPO], k: 2 });

        expect(result.map((r) => [r.id, r.vectorRank])).toEqual([[a.opId, 1], [b.opId, 2]]);
        expect(result[0]?.vectorSimilarity).toBeGreaterThanOrEqual(0.999);
        expect(result.every((r) => r.textRank === null)).toBe(true);
      });

      it("reports the similarity of a keyword hit that is outside the vector top k", async () => {
        const store = await open();
        const a = remember({ text: "alpha" }, { at: 1000 });
        const b = remember({ text: "beta" }, { at: 1100 });
        await apply(store, a, b);
        await store.vectors.set(a.opId, TEST_FINGERPRINT, X);
        await store.vectors.set(b.opId, TEST_FINGERPRINT, farFromX);

        const result = await store.memories.hybridSearch({ text: "beta", vector: queryOf(X), scopes: [REPO], k: 1 });

        const row = result.find((r) => r.id === b.opId);
        expect(row).toMatchObject({ textRank: 1, vectorRank: null });
        expect(row?.vectorSimilarity).toBeCloseTo(0, 5);
        expect(result.find((r) => r.id === a.opId)).toMatchObject({ vectorRank: 1, textRank: null });
      });

      it("finds a memory by keyword before its vector exists, even when the query carries a vector", async () => {
        const store = await open();
        const embedded = remember({ text: "alpha note" }, { at: 1000 });
        const fresh = remember({ text: "pnpm note" }, { at: 1100 });
        await apply(store, embedded, fresh);
        await store.vectors.set(embedded.opId, TEST_FINGERPRINT, X);

        const result = await store.memories.hybridSearch({ text: "pnpm", vector: queryOf(X), scopes: [REPO], k: 10 });

        expect(result.find((r) => r.id === fresh.opId)).toEqual({
          id: fresh.opId,
          scope: REPO,
          pinned: false,
          createdAt: 1100,
          textRank: 1,
          vectorRank: null,
          vectorSimilarity: null,
        });
        expect(result.find((r) => r.id === embedded.opId)).toMatchObject({ vectorRank: 1, textRank: null });
      });

      it("ignores vectors stored under another fingerprint", async () => {
        const store = await open();
        const a = remember({ text: "alpha" });
        await apply(store, a);
        await store.vectors.set(a.opId, OTHER_FINGERPRINT, X);

        const result = await store.memories.hybridSearch({ text: "", vector: queryOf(X), scopes: [REPO], k: 10 });

        expect(result).toEqual([]);
        expect(await store.memories.nearest(queryOf(X), [REPO], 10)).toEqual([]);
        const keyword = await store.memories.hybridSearch({ text: "alpha", vector: queryOf(X), scopes: [REPO], k: 10 });
        expect(keyword[0]).toMatchObject({ vectorRank: null, vectorSimilarity: null, textRank: 1 });
      });

      it("never returns superseded, forgotten, expired or out-of-scope versions", async () => {
        const store = await open();
        const old = remember({ text: "pnpm old" }, { at: 1000 });
        const next = revise(old.opId, { text: "pnpm new" }, { at: 1100 });
        const gone = remember({ text: "pnpm gone" }, { at: 1200 });
        const stale = remember({ text: "pnpm stale" }, { at: 1300 });
        const elsewhere = remember({ text: "pnpm elsewhere", scope: OTHER_REPO }, { at: 1400 });
        await apply(store, old, next, gone, stale, elsewhere);
        await apply(store, forget(gone.opId, [gone.opId], { at: 2000 }), expire(stale.opId, 1500, { at: 3000 }));
        for (const op of [next, elsewhere]) await store.vectors.set(op.opId, TEST_FINGERPRINT, X);

        const result = await store.memories.hybridSearch({ text: "pnpm", vector: queryOf(X), scopes: [REPO], k: 10 });

        expect(result.map((r) => r.id)).toEqual([next.opId]);
        const both = await store.memories.hybridSearch({ text: "pnpm", vector: null, scopes: [REPO, OTHER_REPO], k: 10 });
        expect(both.map((r) => r.id).sort()).toEqual([next.opId, elsewhere.opId].sort());
        expect(await store.memories.hybridSearch({ text: "pnpm", vector: null, scopes: [], k: 10 })).toEqual([]);
      });

      it("returns at most k hits per list", async () => {
        const store = await open();
        const ops = Array.from({ length: 6 }, (_, i) => remember({ text: `pnpm note ${i}` }, { at: 1000 + i * 10 }));
        await apply(store, ...ops);
        for (const [i, op] of ops.entries()) {
          await store.vectors.set(op.opId, TEST_FINGERPRINT, unitVector({ 0: 1, [i + 1]: 0.1 * (i + 1) }));
        }

        const result = await store.memories.hybridSearch({ text: "pnpm", vector: queryOf(X), scopes: [REPO], k: 2 });

        expect(result.filter((r) => r.textRank !== null)).toHaveLength(2);
        expect(result.filter((r) => r.vectorRank !== null)).toHaveLength(2);
        expect(result.length).toBeLessThanOrEqual(4);
      });

      it("sorts by the better of the two ranks, ties by id", async () => {
        const store = await open();
        const textHit = remember({ text: "pnpm" }, { at: 1000 });
        const vectorHit = remember({ text: "other" }, { at: 1100 });
        const textSecond = remember({ text: "pnpm pnpm other" }, { at: 900 });
        await apply(store, textHit, vectorHit, textSecond);
        await store.vectors.set(vectorHit.opId, TEST_FINGERPRINT, X);

        const result = await store.memories.hybridSearch({ text: "pnpm", vector: queryOf(X), scopes: [REPO], k: 5 });

        const rank1 = result.filter((r) => Math.min(r.textRank ?? Infinity, r.vectorRank ?? Infinity) === 1);
        expect(result.slice(0, rank1.length)).toEqual(rank1);
        expect(rank1.map((r) => r.id)).toEqual(rank1.map((r) => r.id).sort());
        expect(result.at(-1)?.textRank).toBe(2);
      });

      it("carries pinned and createdAt of the memory", async () => {
        const store = await open();
        const a = remember({ text: "pnpm" }, { at: 1234 });
        await apply(store, a, pin(a.opId, true, { at: 2000 }));
        const [candidate] = await store.memories.hybridSearch({ text: "pnpm", vector: null, scopes: [REPO], k: 1 });
        expect(candidate).toMatchObject({ pinned: true, createdAt: 1234 });
      });

      it.each(['"pnpm" OR NOT -x*', "pnpm AND (", "NEAR(a b)", "col:val *", '"', "", "   "])(
        "treats %j as plain words and does not throw",
        async (text) => {
          const store = await open();
          await apply(store, remember({ text: "Use pnpm in this repo" }));
          await expect(store.memories.hybridSearch({ text, vector: null, scopes: [REPO], k: 10 })).resolves.toBeDefined();
        },
      );

      it("rejects k outside 1..200 with RangeError", async () => {
        const store = await open();
        await expect(store.memories.hybridSearch({ text: "a", vector: null, scopes: [REPO], k: 0 })).rejects.toBeInstanceOf(RangeError);
        await expect(store.memories.hybridSearch({ text: "a", vector: null, scopes: [REPO], k: 201 })).rejects.toBeInstanceOf(RangeError);
      });
    });

    describe("nearest and nearestInScope", () => {
      it("order by similarity descending, ties by id, at most k, scoped", async () => {
        const store = await open();
        const a = remember({ text: "a" }, { at: 1000 });
        const b = remember({ text: "b" }, { at: 1100 });
        const c = remember({ text: "c" }, { at: 1200 });
        const d = remember({ text: "d", scope: OTHER_REPO }, { at: 1300 });
        await apply(store, a, b, c, d);
        await store.vectors.set(a.opId, TEST_FINGERPRINT, nearX);
        await store.vectors.set(b.opId, TEST_FINGERPRINT, X);
        await store.vectors.set(c.opId, TEST_FINGERPRINT, X);
        await store.vectors.set(d.opId, TEST_FINGERPRINT, X);
        const tied = [b.opId, c.opId].sort();

        const hits = await store.memories.nearest(queryOf(X), [REPO], 3);
        expect(hits.map((h) => h.id)).toEqual([...tied, a.opId]);
        expect(hits[0]?.similarity).toBeGreaterThanOrEqual(0.999);
        expect(hits[2]?.similarity).toBeLessThan(hits[0]?.similarity ?? 0);

        expect((await store.memories.nearest(queryOf(X), [REPO, OTHER_REPO], 2)).map((h) => h.id)).toHaveLength(2);
        expect((await store.memories.nearestInScope(OTHER_REPO, queryOf(X), 5)).map((h) => h.id)).toEqual([d.opId]);
        expect(await store.memories.nearestInScope("global", queryOf(X), 5)).toEqual([]);
      });

      it("reject k outside 1..200 with RangeError", async () => {
        const store = await open();
        await expect(store.memories.nearest(queryOf(X), [REPO], 0)).rejects.toBeInstanceOf(RangeError);
        await expect(store.memories.nearestInScope(REPO, queryOf(X), 201)).rejects.toBeInstanceOf(RangeError);
      });

      it("are not affected by changing the array that was passed to vectors.set", async () => {
        const store = await open();
        const a = remember({ text: "a" });
        await apply(store, a);
        const mine = Float32Array.from(X);
        await store.vectors.set(a.opId, TEST_FINGERPRINT, mine);
        mine.fill(0);
        mine[7] = 1;

        const [hit] = await store.memories.nearest(queryOf(X), [REPO], 1);
        expect(hit?.similarity).toBeGreaterThanOrEqual(0.999);
      });
    });
  });
}
