import type { MemoryId } from "../../core/op/ids.ts";
import { compareOrderKey } from "../../core/op/order.ts";
import type { MemoryScope } from "../../core/op/types.ts";
import type {
  HybridQuery,
  MemoryReads,
  MemoryRecord,
  StoreCandidate,
  VectorHit,
  VectorQuery,
} from "../../core/ports/index.ts";
import { K_LIMIT, requireInRange, rowKey } from "./cursor.ts";
import { attempt, isSearchable, vectorKey, type Tables } from "./tables.ts";

const TOKEN = /[\p{L}\p{N}]+/gu;

export function tokenize(text: string): Set<string> {
  return new Set(text.toLowerCase().match(TOKEN) ?? []);
}

/** Cosine similarity; null when the vectors cannot be compared (length mismatch, zero norm). */
function cosine(a: Float32Array, b: Float32Array): number | null {
  if (a.length !== b.length) return null;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return normA === 0 || normB === 0 ? null : dot / Math.sqrt(normA * normB);
}

export function searchableIn(t: Tables, scopes: readonly MemoryScope[]): MemoryRecord[] {
  return [...t.rows.values()].filter((row) => isSearchable(row) && scopes.some((s) => row.content?.scope === s));
}

/** Searchable rows in scope that hold a vector with the query's fingerprint, best first. */
function similarities(t: Tables, rows: readonly MemoryRecord[], query: VectorQuery): VectorHit[] {
  const hits: VectorHit[] = [];
  for (const row of rows) {
    const stored = t.vectors.get(vectorKey(query.fingerprint, row.id));
    if (stored === undefined) continue;
    const similarity = cosine(query.vector, stored.vector);
    if (similarity !== null) hits.push({ id: row.id, similarity });
  }
  return hits.sort((a, b) => b.similarity - a.similarity || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** 1-based text ranks of the top `k` rows that match at least one query token. */
function textRanks(rows: readonly MemoryRecord[], text: string, k: number): Map<MemoryId, number> {
  const query = tokenize(text);
  const scored = rows.flatMap((row) => {
    const words = tokenize(`${row.content?.text ?? ""} ${(row.content?.tags ?? []).join(" ")}`);
    const score = [...query].filter((token) => words.has(token)).length;
    return score > 0 ? [{ row, score }] : [];
  });
  scored.sort((a, b) => b.score - a.score || compareOrderKey(rowKey(b.row), rowKey(a.row)));
  return new Map(scored.slice(0, k).map(({ row }, i) => [row.id, i + 1]));
}

function hybridSearch(t: Tables, query: HybridQuery): StoreCandidate[] {
  requireInRange("k", query.k, K_LIMIT);
  const rows = searchableIn(t, query.scopes);
  const texts = textRanks(rows, query.text, query.k);
  const sims = query.vector === null ? [] : similarities(t, rows, query.vector);
  const similarity = new Map(sims.map((hit) => [hit.id, hit.similarity]));
  const vectorRanks = new Map(sims.slice(0, query.k).map((hit, i) => [hit.id, i + 1]));
  const infinity = Number.POSITIVE_INFINITY;
  const best = (id: MemoryId): number => Math.min(texts.get(id) ?? infinity, vectorRanks.get(id) ?? infinity);
  return rows
    .filter((row) => texts.has(row.id) || vectorRanks.has(row.id))
    .map((row) => ({
      id: row.id,
      scope: row.content?.scope ?? "global",
      pinned: row.pinned,
      createdAt: row.createdAt,
      vectorRank: vectorRanks.get(row.id) ?? null,
      vectorSimilarity: similarity.get(row.id) ?? null,
      textRank: texts.get(row.id) ?? null,
    }))
    .sort((a, b) => best(a.id) - best(b.id) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function nearest(t: Tables, query: VectorQuery, scopes: readonly MemoryScope[], k: number): VectorHit[] {
  requireInRange("k", k, K_LIMIT);
  return similarities(t, searchableIn(t, scopes), query).slice(0, k);
}

export function createSearchReads(
  read: () => Tables,
): Pick<MemoryReads, "hybridSearch" | "nearest" | "nearestInScope"> {
  return {
    hybridSearch: (query) => attempt(() => hybridSearch(read(), query)),
    nearest: (query, scopes, k) => attempt(() => nearest(read(), query, scopes, k)),
    nearestInScope: (scope, query, k) => attempt(() => nearest(read(), query, [scope], k)),
  };
}
