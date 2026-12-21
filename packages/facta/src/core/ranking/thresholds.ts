/*
 * Similarity thresholds and the per-prompt selection rule (docs/design.md, "Recall"). Pure: the
 * store computes similarities, this file only decides what they mean.
 */

/** Starting value; recalibrated on the local embedder by #19. >= : remember revises the match. */
export const DEDUP_SIMILARITY = 0.95;
/** Starting value; recalibrated on the local embedder by #19. >= : reported as related (not persisted in v1). */
export const RELATED_SIMILARITY = 0.8;
/** Starting value; recalibrated on the local embedder by #19. < : a vector match is discarded in recall. */
export const MIN_VECTOR_SIMILARITY = 0.55;
/** Starting value; recalibrated on the local embedder by #19. Per-prompt recall floor. */
export const PROMPT_MIN_SIMILARITY = 0.7;
/** Starting value; recalibrated on the local embedder by #19. Per-prompt recall gap to the next candidate. */
export const PROMPT_MARGIN = 0.05;
/** Starting value; recalibrated on the local embedder by #19. Per-prompt recall injects at most this many. */
export const PROMPT_MAX_RESULTS = 3;

/** Absorbs binary float noise in differences such as 0.85 - 0.80 (= 0.04999...) at the margin boundary. */
const MARGIN_EPSILON = 1e-9;

export type SimilarityClass = "duplicate" | "related" | "unrelated";

export interface SimilarityMatch {
  readonly id: string;
  readonly similarity: number;
}

/** How far past ±1 a cosine may land from float rounding (float32 storage, accumulated sums). */
export const SIMILARITY_ROUNDING = 1e-6;

/** Cosine similarity must be a number in [-1, 1], give or take rounding; anything else is a caller bug. */
export function assertSimilarity(similarity: number): void {
  if (!(Math.abs(similarity) <= 1 + SIMILARITY_ROUNDING)) {
    throw new RangeError(`similarity must be in [-1, 1], got ${similarity}`);
  }
}

export function classifySimilarity(similarity: number): SimilarityClass {
  assertSimilarity(similarity);
  if (similarity >= DEDUP_SIMILARITY) return "duplicate";
  if (similarity >= RELATED_SIMILARITY) return "related";
  return "unrelated";
}

export interface PromptRecallOptions {
  readonly minSimilarity?: number;
  readonly margin?: number;
  readonly maxResults?: number;
}

/**
 * Per-prompt recall. Sort by similarity desc (ties: id asc), then return the top cluster: the
 * shortest prefix s1..sj (1 <= j <= maxResults) followed by a gap of at least `margin` to s_{j+1},
 * provided s_j is at least `minSimilarity`. The cluster ends at the FIRST clear gap, so a match
 * well above the rest is injected alone even when lower matches form a cluster of their own.
 * If no such j exists, return [].
 *
 * When there is no s_{j+1}, nothing competes with s_j, so the margin holds (docs/design.md,
 * "Recall": a margin over the next-best candidate). Callers ask the store for `maxResults + 1`
 * neighbours, so this only happens when the scope holds fewer memories than that. Near-equal
 * matches with further neighbours close behind inject nothing.
 */
export function selectPromptRecall(
  matches: readonly SimilarityMatch[],
  options: PromptRecallOptions = {},
): SimilarityMatch[] {
  const minSimilarity = options.minSimilarity ?? PROMPT_MIN_SIMILARITY;
  const margin = options.margin ?? PROMPT_MARGIN;
  const maxResults = options.maxResults ?? PROMPT_MAX_RESULTS;
  for (const match of matches) assertSimilarity(match.similarity);
  const sorted = [...matches].sort(
    (a, b) => b.similarity - a.similarity || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  for (let j = 1; j <= Math.min(maxResults, sorted.length); j += 1) {
    const last = sorted[j - 1] as SimilarityMatch;
    if (last.similarity < minSimilarity) return []; // sorted: every later item is lower still
    const next = sorted[j];
    const separated = next === undefined || last.similarity - next.similarity >= margin - MARGIN_EPSILON;
    if (separated) return sorted.slice(0, j);
  }
  return [];
}
