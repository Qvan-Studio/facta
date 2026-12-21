import type { MemoryScope } from "../op/types.ts";
import { DEFAULT_RECENCY, pinFactor, recencyFactor, scopeFactor, type RecencyOptions } from "./boosts.ts";
import type { Candidate } from "./candidate.ts";
import { DEFAULT_RRF_WEIGHTS, rrfScore, type RrfWeights } from "./rrf.ts";
import { MIN_VECTOR_SIMILARITY } from "./thresholds.ts";

export interface RankOptions {
  readonly now: number;
  readonly currentScope: MemoryScope | null;
  readonly limit: number;
  readonly weights?: RrfWeights; // eval and #19 pass tuned weights without code changes
  readonly recency?: RecencyOptions; // default DEFAULT_RECENCY
  readonly minVectorSimilarity?: number; // default MIN_VECTOR_SIMILARITY
}

export interface RankedCandidate extends Candidate {
  readonly rrf: number;
  readonly score: number;
}

function compareRanked(a: RankedCandidate, b: RankedCandidate): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.lastActiveAt !== b.lastActiveAt) return b.lastActiveAt - a.lastActiveAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Weighted RRF of the vector and keyword ranks, times the scope, pin and recency factors.
 * A vector match below the minimum similarity counts as missing from the vector list; a
 * candidate with no surviving rank is dropped. Scope is not filtered here: the store query
 * already restricts it. Returns new objects and leaves the input untouched.
 */
export function rankCandidates(candidates: readonly Candidate[], options: RankOptions): RankedCandidate[] {
  const weights = options.weights ?? DEFAULT_RRF_WEIGHTS;
  const recency = options.recency ?? DEFAULT_RECENCY;
  const minSimilarity = options.minVectorSimilarity ?? MIN_VECTOR_SIMILARITY;
  const ranked: RankedCandidate[] = [];
  for (const c of candidates) {
    const vectorSurvives = c.vectorSimilarity !== null && c.vectorSimilarity >= minSimilarity;
    const vectorRank = vectorSurvives ? c.vectorRank : null;
    if (vectorRank === null && c.textRank === null) continue;
    const rrf = rrfScore(vectorRank, c.textRank, weights);
    const score =
      rrf * scopeFactor(c.scope, options.currentScope) * pinFactor(c.pinned) * recencyFactor(c.lastActiveAt, options.now, recency);
    ranked.push({ ...c, rrf, score });
  }
  return ranked.sort(compareRanked).slice(0, Math.max(0, options.limit));
}
