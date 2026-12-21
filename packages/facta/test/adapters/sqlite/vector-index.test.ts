import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SqliteDriver } from "../../../src/adapters/sqlite/driver.ts";
import { createSqliteStore, type SqliteStoreOptions } from "../../../src/adapters/sqlite/index.ts";
import { vecTableName } from "../../../src/adapters/sqlite/vector-index.ts";
import type { Store } from "../../../src/core/ports/index.ts";
import { apply } from "../../contract/harness.ts";
import { forget, pin, remember, resetOpBuilders, revise } from "../../support/ops.ts";
import { count, openRaw, readVectors, vecTableNames } from "../../support/sqlite-raw.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { unitVector } from "../../support/vectors.ts";

const REPO = "repo:acme/widgets" as const;
const FP_A = "model-a|768|v1";
const FP_B = "model-b|384|v1";

function vec384(index: number): Float32Array {
  const vector = new Float32Array(384);
  vector[index] = 1;
  return vector;
}

describe("per-fingerprint vector tables", () => {
  const tempDir = useTempDirs();
  const open: { store: Store; raw: SqliteDriver }[] = [];
  beforeEach(resetOpBuilders);
  afterEach(async () => {
    for (const { store, raw } of open.splice(0)) {
      raw.close();
      await store.close();
    }
  });

  async function setup(extra: Partial<SqliteStoreOptions> = {}): Promise<{ store: Store; raw: SqliteDriver }> {
    const path = join(await tempDir(), "facta.db");
    const store = await createSqliteStore({ path, ...extra });
    const handle = { store, raw: openRaw(path) };
    open.push(handle);
    return handle;
  }

  it("keeps fingerprints apart: no result crosses tables, and pending(B) lists every searchable version", async () => {
    const { store, raw } = await setup();
    const a = remember({ text: "alpha" }, { at: 1000 });
    const b = remember({ text: "beta" }, { at: 1100 });
    await apply(store, a, b);
    await store.vectors.set(a.opId, FP_A, unitVector({ 0: 1 }));
    await store.vectors.set(b.opId, FP_A, unitVector({ 1: 1 }));

    const queryB = { vector: vec384(0), fingerprint: FP_B };
    expect(await store.memories.nearest(queryB, [REPO], 10)).toEqual([]);
    expect(await store.memories.hybridSearch({ text: "", vector: queryB, scopes: [REPO], k: 10 })).toEqual([]);
    expect((await store.vectors.pending(FP_B, 10)).map((j) => j.id)).toEqual([a.opId, b.opId]);
    expect(await store.vectors.backlog(FP_B)).toBe(2);

    await store.vectors.set(a.opId, FP_B, vec384(0));
    expect((await store.memories.nearest(queryB, [REPO], 10)).map((h) => h.id)).toEqual([a.opId]);
    const queryA = { vector: unitVector({ 0: 1 }), fingerprint: FP_A };
    expect((await store.memories.nearest(queryA, [REPO], 10)).map((h) => h.id)).toEqual([a.opId, b.opId]);
    expect(vecTableNames(raw)).toEqual([vecTableName(FP_A), vecTableName(FP_B)].sort());
  });

  it("erases a forgotten version's vector bytes from vec0's storage, not just its index entry", async () => {
    // "Forget means forget": pins sqlite-vec's behaviour of zeroing a deleted vector in its chunk blob.
    const { store, raw } = await setup();
    const a = remember({ text: "alpha" }, { at: 1000 });
    await apply(store, a);
    const raw768 = Float32Array.from({ length: 768 }, (_, i) => 0.001 * ((i * 7919) % 997) + 0.0005);
    const norm = Math.hypot(...raw768);
    const vector = raw768.map((x) => x / norm);
    await store.vectors.set(a.opId, FP_A, vector);
    const needle = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
    const shadowBlobsHolding = (): string[] => {
      const tables = raw
        .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE ?")
        .all<{ name: string }>(`${vecTableName(FP_A)}_%`);
      return tables.flatMap(({ name }) =>
        raw
          .prepare(`SELECT * FROM "${name}"`)
          .all<Record<string, unknown>>()
          .flatMap((row) => Object.entries(row))
          .filter(([, value]) => value instanceof Uint8Array && Buffer.from(value).includes(needle))
          .map(([column]) => `${name}.${column}`),
      );
    };
    expect(shadowBlobsHolding()).not.toEqual([]);

    await apply(store, forget(a.opId, [a.opId]));
    expect(shadowBlobsHolding()).toEqual([]);
  });

  it("drops the other fingerprints' tables and rows once the active one has no backlog", async () => {
    const { store, raw } = await setup({ vectorIndex: { fingerprint: FP_B, dimensions: 384 } });
    const a = remember({ text: "alpha" }, { at: 1000 });
    const b = remember({ text: "beta" }, { at: 1100 });
    await apply(store, a, b);
    await store.vectors.set(a.opId, FP_A, unitVector({ 0: 1 }));
    await store.vectors.set(b.opId, FP_A, unitVector({ 1: 1 }));

    await store.vectors.set(a.opId, FP_B, vec384(0));
    expect(vecTableNames(raw)).toHaveLength(2); // backlog(B) is 1: A is still needed

    await store.vectors.set(b.opId, FP_B, vec384(1));

    expect(vecTableNames(raw)).toEqual([vecTableName(FP_B)]);
    expect(raw.prepare("SELECT fingerprint FROM vec_indexes").all()).toEqual([{ fingerprint: FP_B }]);
    expect(raw.prepare("SELECT DISTINCT fingerprint FROM vector_rows").all()).toEqual([{ fingerprint: FP_B }]);
    expect(await store.memories.nearest({ vector: unitVector({ 0: 1 }), fingerprint: FP_A }, [REPO], 10)).toEqual([]);
    expect((await store.memories.nearest({ vector: vec384(1), fingerprint: FP_B }, [REPO], 10))[0]?.id).toBe(b.opId);
  });

  it("retires only when the active fingerprint drains, not when another one does", async () => {
    const { store, raw } = await setup({ vectorIndex: { fingerprint: FP_B, dimensions: 384 } });
    const a = remember({ text: "alpha" }, { at: 1000 });
    const b = remember({ text: "beta" }, { at: 1100 });
    await apply(store, a, b);
    await store.vectors.set(a.opId, FP_B, vec384(0)); // the active index is still behind: b is pending

    await store.vectors.set(a.opId, FP_A, unitVector({ 0: 1 }));
    await store.vectors.set(b.opId, FP_A, unitVector({ 1: 1 }));

    expect(await store.vectors.backlog(FP_A)).toBe(0);
    expect(await store.vectors.backlog(FP_B)).toBe(1);
    expect(vecTableNames(raw)).toEqual([vecTableName(FP_A), vecTableName(FP_B)].sort());
  });

  it("throws RangeError for a vector whose length differs from its index, and writes nothing", async () => {
    const { store, raw } = await setup({ vectorIndex: { fingerprint: FP_B, dimensions: 384 } });
    const a = remember({ text: "alpha" });
    await apply(store, a);

    await expect(store.vectors.set(a.opId, FP_B, unitVector({ 0: 1 }))).rejects.toBeInstanceOf(RangeError); // active: 384
    await store.vectors.set(a.opId, FP_A, unitVector({ 0: 1 }));
    await expect(store.vectors.set(a.opId, FP_A, vec384(0))).rejects.toBeInstanceOf(RangeError); // existing table: 768

    expect(readVectors(raw).map((v) => v.fingerprint)).toEqual([FP_A]);
    expect(count(raw, "vector_rows")).toBe(1);
    expect(await store.vectors.backlog(FP_B)).toBe(1);
  });

  it("throws RangeError for an empty vector before creating any table", async () => {
    const { store, raw } = await setup();
    const a = remember({ text: "alpha" });
    await apply(store, a);

    await expect(store.vectors.set(a.opId, FP_A, new Float32Array(0))).rejects.toBeInstanceOf(RangeError);

    expect(vecTableNames(raw)).toEqual([]);
  });

  it("creates no table for a skipped set", async () => {
    const { store, raw } = await setup();
    const a = remember({ text: "alpha" });
    await apply(store, a, forget(a.opId, [a.opId]));

    expect(await store.vectors.set(a.opId, FP_A, unitVector({ 0: 1 }))).toBe("skipped");

    expect(vecTableNames(raw)).toEqual([]);
    expect(count(raw, "vec_indexes")).toBe(0);
  });

  it("answers a query vector of the wrong length with no vector hits instead of an error", async () => {
    const { store } = await setup();
    const a = remember({ text: "alpha" });
    await apply(store, a);
    await store.vectors.set(a.opId, FP_A, unitVector({ 0: 1 }));

    const query = { vector: vec384(0), fingerprint: FP_A };
    expect(await store.memories.nearest(query, [REPO], 5)).toEqual([]);
    const [hit] = await store.memories.hybridSearch({ text: "alpha", vector: query, scopes: [REPO], k: 5 });
    expect(hit).toMatchObject({ textRank: 1, vectorRank: null, vectorSimilarity: null });
  });

  it("keeps the vector bytes of a version whose content did not change across a re-reduce (I5)", async () => {
    const { store, raw } = await setup();
    const a = remember({ text: "alpha" });
    await apply(store, a);
    await store.vectors.set(a.opId, FP_A, unitVector({ 3: 1, 4: 0.5 }));
    const before = readVectors(raw);

    await apply(store, pin(a.opId, true));
    await apply(store, revise(a.opId, { text: "alpha two" }));

    const after = readVectors(raw).find((v) => v.seq === before[0]?.seq);
    expect(after).toMatchObject({ bytes: before[0]?.bytes, searchable: 0 }); // superseded: kept, flag off
    expect(await store.vectors.backlog(FP_A)).toBe(1); // only the new head is pending
  });

  it("deletes the vector and the FTS entry of a version whose content is dropped", async () => {
    const { store, raw } = await setup();
    const a = remember({ text: "alpha" });
    await apply(store, a);
    await store.vectors.set(a.opId, FP_A, unitVector({ 0: 1 }));
    expect(count(raw, "vector_rows")).toBe(1);

    await apply(store, forget(a.opId, [a.opId]));

    expect(readVectors(raw)).toEqual([]);
    expect(count(raw, "vector_rows")).toBe(0);
    expect(raw.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'alpha'").all()).toEqual([]);
  });

  it("binds a vector that is a view into a larger buffer by its own bytes", async () => {
    const { store } = await setup();
    const a = remember({ text: "alpha" });
    await apply(store, a);
    const big = new Float32Array(768 * 2);
    big.set(unitVector({ 5: 1 }), 768);
    const view = big.subarray(768); // byteOffset != 0, shares a 2x larger buffer

    await store.vectors.set(a.opId, FP_A, view);

    const [hit] = await store.memories.nearest({ vector: unitVector({ 5: 1 }), fingerprint: FP_A }, [REPO], 1);
    expect(hit?.similarity).toBeGreaterThanOrEqual(0.999);
  });
});
