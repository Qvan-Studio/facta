import type { VectorStore } from "../../core/ports/index.ts";
import type { SqliteDriver } from "./driver.ts";
import { requirePositiveInt } from "./cursor.ts";
import { big, vectorBytes } from "./rows.ts";
import {
  dropOtherIndexes,
  ensureIndex,
  hasOtherIndexes,
  scopeIdOf,
} from "./vector-index.ts";
import { writeTx } from "./write-tx.ts";
import type { WriteLock } from "./write-lock.ts";

export interface VectorsOptions {
  /** The embedder's active index (SqliteStoreOptions.vectorIndex). */
  readonly vectorIndex?: { readonly fingerprint: string; readonly dimensions: number };
  /** Tests only: called after the vec0 insert and before COMMIT. */
  readonly onVectorWrite?: () => void;
  readonly now: () => number;
}

// Searchable (live, with content) and no vector row for the fingerprint, in order-key order.
const PENDING_FROM = `
  FROM memories m
  WHERE m.status = 'live' AND m.text IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM vector_rows v WHERE v.fingerprint = ? AND v.memory_seq = m.seq)`;

interface SetTarget {
  readonly seq: number;
  readonly scope: string;
}

function pending(db: SqliteDriver, fingerprint: string, limit: number): { id: string; text: string }[] {
  requirePositiveInt("pending limit", limit);
  return db
    .prepare(`SELECT m.id, m.text ${PENDING_FROM} ORDER BY m.hlc, m.device_id, m.id LIMIT ?`)
    .all<{ id: string; text: string }>(fingerprint, limit);
}

function hasPending(db: SqliteDriver, fingerprint: string): boolean {
  return db.prepare(`SELECT 1 AS x ${PENDING_FROM} LIMIT 1`).get(fingerprint) !== undefined;
}

/** The version a job may still write: searchable now, else null (a job that raced a Forget). */
function searchableTarget(db: SqliteDriver, id: string): SetTarget | null {
  const row = db
    .prepare("SELECT seq, scope FROM memories WHERE id = ? AND status = 'live' AND text IS NOT NULL")
    .get<{ seq: number; scope: string }>(id);
  return row === undefined ? null : { seq: row.seq, scope: row.scope };
}

function checkDimensions(opts: VectorsOptions, fingerprint: string, vector: Float32Array): void {
  if (vector.length === 0) throw new RangeError("A vector needs at least one dimension.");
  const active = opts.vectorIndex;
  if (active !== undefined && active.fingerprint === fingerprint && active.dimensions !== vector.length) {
    throw new RangeError(`Vector has ${vector.length} dimensions but the active index expects ${active.dimensions}.`);
  }
}

function storeVector(db: SqliteDriver, opts: VectorsOptions, target: SetTarget, fingerprint: string, vector: Float32Array): void {
  const index = ensureIndex(db, fingerprint, vector.length, opts.now());
  const seq = big(target.seq);
  db.prepare(`DELETE FROM ${index.table_name} WHERE rowid = ?`).run(seq);
  db.prepare(`INSERT INTO ${index.table_name} (rowid, embedding, scope_id, searchable) VALUES (?, ?, ?, ?)`).run(
    seq,
    vectorBytes(vector),
    big(scopeIdOf(db, target.scope)),
    big(1),
  );
  db.prepare("INSERT INTO vector_rows (fingerprint, memory_seq) VALUES (?, ?) ON CONFLICT DO NOTHING").run(
    fingerprint,
    target.seq,
  );
  opts.onVectorWrite?.();
}

/** Once the active index has no backlog, no other fingerprint is needed any more. */
function retireOthersIfDrained(db: SqliteDriver, opts: VectorsOptions, fingerprint: string): void {
  if (opts.vectorIndex?.fingerprint !== fingerprint) return;
  if (hasOtherIndexes(db, fingerprint) && !hasPending(db, fingerprint)) dropOtherIndexes(db, fingerprint);
}

export function createVectorStore(db: SqliteDriver, lock: WriteLock, opts: VectorsOptions): VectorStore {
  return {
    pending: async (fingerprint, limit) => pending(db, fingerprint, limit),
    backlog: async (fingerprint) =>
      db.prepare(`SELECT count(*) AS n ${PENDING_FROM}`).get<{ n: number }>(fingerprint)?.n ?? 0,
    set: (versionId, fingerprint, vector) =>
      writeTx(db, lock, () => {
        const target = searchableTarget(db, versionId);
        if (target === null) return "skipped" as const;
        checkDimensions(opts, fingerprint, vector);
        storeVector(db, opts, target, fingerprint, vector);
        retireOthersIfDrained(db, opts, fingerprint);
        return "stored" as const;
      }),
  };
}
