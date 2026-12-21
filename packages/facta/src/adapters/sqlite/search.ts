import type {
  HybridQuery,
  MemoryReads,
  StoreCandidate,
  VectorHit,
  VectorQuery,
} from "../../core/ports/index.ts";
import { K_LIMIT, requireInRange } from "./cursor.ts";
import type { SqliteDriver } from "./driver.ts";
import { toFtsMatch } from "./fts-query.ts";
import { big, vectorBytes } from "./rows.ts";
import { findIndex, findScopeId, type VecIndex } from "./vector-index.ts";

/*
 * Keyword and vector search. The store returns ranks; the service fuses them with the domain RRF
 * (#11). No threshold and no boost here. A candidate's id is its tie-break everywhere, never `seq`
 * (it differs between replicas).
 */

interface Known {
  readonly seq: number;
  readonly id: string;
  readonly scope: StoreCandidate["scope"];
  readonly pinned: number;
  readonly created_at: number;
}
interface VectorRow {
  readonly seq: number;
  readonly distance: number;
}

const KNOWN_COLUMNS = "m.seq, m.id, m.scope, m.pinned, m.created_at";
const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** BM25 over the searchable rows in scope, best first; weights text 1.0 and tags 0.5 (fixed, not tuned). */
function textList(db: SqliteDriver, query: HybridQuery): Known[] {
  const match = toFtsMatch(query.text);
  if (match === null) return [];
  return db
    .prepare(
      `SELECT ${KNOWN_COLUMNS}, bm25(memories_fts, 1.0, 0.5) AS score
       FROM memories_fts JOIN memories m ON m.seq = memories_fts.rowid
       WHERE memories_fts MATCH ? AND m.scope IN (SELECT value FROM json_each(?))
       ORDER BY score, m.id LIMIT ?`,
    )
    .all<Known>(match, JSON.stringify(query.scopes), query.k);
}

function knownBySeq(db: SqliteDriver, seqs: readonly number[]): Map<number, Known> {
  const rows = db
    .prepare(`SELECT ${KNOWN_COLUMNS} FROM memories m WHERE m.seq IN (SELECT value FROM json_each(?))`)
    .all<Known>(JSON.stringify(seqs));
  return new Map(rows.map((row) => [row.seq, row]));
}

/** The index the query's vectors live in; null when there is none or the dimensions differ. */
function indexFor(db: SqliteDriver, query: VectorQuery): VecIndex | null {
  const index = findIndex(db, query.fingerprint);
  return index !== undefined && index.dimensions === query.vector.length ? index : null;
}

/** KNN per scope (vec0 metadata filters take no IN), merged by (distance, id), best `k`. */
function vectorList(db: SqliteDriver, index: VecIndex, query: VectorQuery, scopes: readonly string[], k: number): { known: Known; similarity: number }[] {
  const select = db.prepare(
    `SELECT rowid AS seq, distance FROM ${index.table_name}
     WHERE embedding MATCH ? AND k = ? AND scope_id = ? AND searchable = 1`,
  );
  const hits: VectorRow[] = [];
  for (const scope of new Set(scopes)) {
    const scopeId = findScopeId(db, scope);
    if (scopeId === undefined) continue;
    hits.push(...select.all<VectorRow>(vectorBytes(query.vector), big(k), big(scopeId)));
  }
  const known = knownBySeq(db, hits.map((hit) => hit.seq));
  return hits
    .flatMap((hit) => {
      const row = known.get(hit.seq);
      return row === undefined || !Number.isFinite(hit.distance) ? [] : [{ known: row, similarity: 1 - hit.distance }];
    })
    .sort((a, b) => b.similarity - a.similarity || byId(a.known, b.known))
    .slice(0, k);
}

/** Similarity of the given versions to the query, whether or not they are in the top k. */
function similaritiesOf(db: SqliteDriver, index: VecIndex, query: VectorQuery, seqs: readonly number[]): Map<number, number> {
  const rows = db
    .prepare(
      `SELECT rowid AS seq, vec_distance_cosine(embedding, ?) AS distance FROM ${index.table_name}
       WHERE rowid IN (SELECT value FROM json_each(?))`,
    )
    .all<VectorRow>(vectorBytes(query.vector), JSON.stringify(seqs));
  return new Map(rows.filter((r) => Number.isFinite(r.distance)).map((r) => [r.seq, 1 - r.distance]));
}

function hybridSearch(db: SqliteDriver, query: HybridQuery): StoreCandidate[] {
  requireInRange("k", query.k, K_LIMIT);
  const texts = textList(db, query);
  const index = query.vector === null ? null : indexFor(db, query.vector);
  const vectors = query.vector === null || index === null ? [] : vectorList(db, index, query.vector, query.scopes, query.k);

  const textRank = new Map(texts.map((row, i) => [row.seq, i + 1]));
  const vectorRank = new Map(vectors.map((hit, i) => [hit.known.seq, i + 1]));
  const similarity = new Map(vectors.map((hit) => [hit.known.seq, hit.similarity]));
  const union = new Map([...texts, ...vectors.map((hit) => hit.known)].map((row) => [row.seq, row]));
  if (query.vector !== null && index !== null) {
    const missing = [...textRank.keys()].filter((seq) => !similarity.has(seq));
    for (const [seq, value] of similaritiesOf(db, index, query.vector, missing)) similarity.set(seq, value);
  }

  const best = (seq: number): number => Math.min(textRank.get(seq) ?? Infinity, vectorRank.get(seq) ?? Infinity);
  return [...union.values()]
    .sort((a, b) => best(a.seq) - best(b.seq) || byId(a, b))
    .map((row) => ({
      id: row.id,
      scope: row.scope,
      pinned: row.pinned === 1,
      createdAt: row.created_at,
      vectorRank: vectorRank.get(row.seq) ?? null,
      vectorSimilarity: similarity.get(row.seq) ?? null,
      textRank: textRank.get(row.seq) ?? null,
    }));
}

function nearest(db: SqliteDriver, query: VectorQuery, scopes: readonly string[], k: number): VectorHit[] {
  requireInRange("k", k, K_LIMIT);
  const index = indexFor(db, query);
  if (index === null) return [];
  return vectorList(db, index, query, scopes, k).map((hit) => ({ id: hit.known.id, similarity: hit.similarity }));
}

export function createSearchReads(db: SqliteDriver): Pick<MemoryReads, "hybridSearch" | "nearest" | "nearestInScope"> {
  return {
    hybridSearch: async (query) => hybridSearch(db, query),
    nearest: async (query, scopes, k) => nearest(db, query, scopes, k),
    nearestInScope: async (scope, query, k) => nearest(db, query, [scope], k),
  };
}
