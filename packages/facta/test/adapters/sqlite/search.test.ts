import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteStore } from "../../../src/adapters/sqlite/index.ts";
import type { Store } from "../../../src/core/ports/index.ts";
import { apply } from "../../contract/harness.ts";
import { expire, forget, remember, resetOpBuilders } from "../../support/ops.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { TEST_FINGERPRINT, unitVector } from "../../support/vectors.ts";

const REPO = "repo:acme/widgets" as const;
const GADGETS = "repo:acme/gadgets" as const;
const X = unitVector({ 0: 1 });

// What the shared suite leaves to the adapter: BM25 weights, stemming, multi-scope KNN merging.
describe("SQLite search", () => {
  const tempDir = useTempDirs();
  const stores: Store[] = [];
  beforeEach(resetOpBuilders);
  afterEach(async () => {
    await Promise.all(stores.splice(0).map((s) => s.close()));
  });
  async function open(): Promise<Store> {
    const store = await createSqliteStore({ path: join(await tempDir(), "facta.db") });
    stores.push(store);
    return store;
  }

  it("ranks a text match above a tag-only match (BM25 weights text 1.0, tags 0.5)", async () => {
    const store = await open();
    const inTags = remember({ text: "other words entirely", tags: ["pnpm"] }, { at: 1000 });
    const inText = remember({ text: "pnpm words entirely", tags: ["other"] }, { at: 1100 });
    await apply(store, inTags, inText);

    const result = await store.memories.hybridSearch({ text: "pnpm", vector: null, scopes: [REPO], k: 10 });

    expect(result.map((r) => [r.id, r.textRank])).toEqual([[inText.opId, 1], [inTags.opId, 2]]);
  });

  it("matches word forms (porter) and ignores case and diacritics", async () => {
    const store = await open();
    const r = remember({ text: "Running the Résumé builder" });
    await apply(store, r);

    for (const text of ["run", "RESUME", "builders"]) {
      const result = await store.memories.hybridSearch({ text, vector: null, scopes: [REPO], k: 10 });
      expect(result.map((c) => c.id)).toEqual([r.opId]);
    }
  });

  it("stops matching a forgotten memory's words at once", async () => {
    const store = await open();
    const r = remember({ text: "Use pnpm in this repo" });
    await apply(store, r);
    await apply(store, forget(r.opId, [r.opId]));

    expect(await store.memories.hybridSearch({ text: "pnpm", vector: null, scopes: [REPO], k: 10 })).toEqual([]);
  });

  it("merges per-scope nearest lists into one top k by similarity, then id", async () => {
    const store = await open();
    const ops = [
      remember({ text: "a", scope: REPO }, { at: 1000 }),
      remember({ text: "b", scope: GADGETS }, { at: 1100 }),
      remember({ text: "c", scope: REPO }, { at: 1200 }),
      remember({ text: "d", scope: GADGETS }, { at: 1300 }),
      remember({ text: "e", scope: "global" }, { at: 1400 }),
    ];
    await apply(store, ...ops);
    const vectors = [X, unitVector({ 0: 1, 1: 0.1 }), unitVector({ 0: 1, 1: 0.2 }), unitVector({ 0: 1, 1: 0.3 }), X];
    for (const [i, op] of ops.entries()) await store.vectors.set(op.opId, TEST_FINGERPRINT, vectors[i] ?? X);
    const query = { vector: X, fingerprint: TEST_FINGERPRINT };

    const hits = await store.memories.nearest(query, [REPO, GADGETS], 3);

    const [a, b, c] = ops;
    expect(hits.map((h) => h.id)).toEqual([a?.opId, b?.opId, c?.opId]);
    const asked = await store.memories.hybridSearch({ text: "", vector: query, scopes: [REPO, GADGETS, "global"], k: 3 });
    expect(asked.filter((r) => r.vectorRank !== null).map((r) => r.vectorRank)).toEqual([1, 2, 3]);
    expect(await store.memories.nearest(query, [], 3)).toEqual([]);
    expect(await store.memories.nearest(query, ["repo:acme/unknown"], 3)).toEqual([]);
  });

  it("does not return an expired head's vector hit", async () => {
    const store = await open();
    const r = remember({ text: "alpha" }, { at: 1000 });
    await apply(store, r);
    await store.vectors.set(r.opId, TEST_FINGERPRINT, X);
    await apply(store, expire(r.opId, 5000, { at: 6000 }));

    expect(await store.memories.nearest({ vector: X, fingerprint: TEST_FINGERPRINT }, [REPO], 5)).toEqual([]);
    expect(await store.vectors.pending(TEST_FINGERPRINT, 5)).toEqual([]);
  });
});
