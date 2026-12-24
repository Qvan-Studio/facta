import type { MemoryKind, MemorySource } from "./op/types.ts";
import {
  DEDUP_SIMILARITY,
  MAX_SIMILAR,
  RELATED_SIMILARITY,
  SIMILAR_SIMILARITY,
  assertSimilarity,
  type SimilarityMatch,
} from "./ranking/thresholds.ts";

/*
 * The dedup decision and the attribute merge for Revise (docs/design.md, "Op model"). The merge
 * runs only on the authoring device; replay never recomputes it, so it reads only its arguments.
 */

export type RememberDecision =
  | { readonly kind: "new"; readonly related: readonly string[]; readonly similar: readonly string[] }
  | { readonly kind: "revise"; readonly prev: SimilarityMatch; readonly related: readonly string[] };

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * `matches` are the store's live heads in the same scope with their similarity. The highest
 * similarity at or above `threshold` is revised (ties: higher id wins). `related` lists the
 * other ids in [RELATED_SIMILARITY, threshold), similarity desc; informational in v1. On a new
 * memory, `similar` lists up to MAX_SIMILAR ids in [SIMILAR_SIMILARITY, threshold), same order,
 * for the agent to merge.
 */
export function decideRemember(
  matches: readonly SimilarityMatch[],
  threshold: number = DEDUP_SIMILARITY,
): RememberDecision {
  for (const match of matches) assertSimilarity(match.similarity);
  const sorted = [...matches].sort((a, b) => b.similarity - a.similarity || compareStrings(b.id, a.id));
  const top = sorted[0];
  const prev = top !== undefined && top.similarity >= threshold ? top : undefined;
  const related = sorted
    .filter((m) => m !== prev && m.similarity >= RELATED_SIMILARITY && m.similarity < threshold)
    .map((m) => m.id);
  if (prev !== undefined) return { kind: "revise", prev, related };
  const similar = sorted
    .filter((m) => m.similarity >= SIMILAR_SIMILARITY && m.similarity < threshold)
    .slice(0, MAX_SIMILAR)
    .map((m) => m.id);
  return { kind: "new", related, similar };
}

/** Whether a `next` write may revise a memory from `prev`: a fact from a transcript never replaces the user's own. */
export function mayRevise(prev: MemorySource, next: MemorySource): boolean {
  return !(prev === "manual" && next === "extracted");
}

export const MAX_TAGS = 16; // the content schema's limit (core/op/schemas.ts)
export const MAX_TAG_CHARS = 48;

export interface NormalizedTags {
  readonly tags: readonly string[];
  readonly dropped: number;
}

function sanitizeTag(tag: string): string {
  return tag
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, MAX_TAG_CHARS);
}

/**
 * Sanitize to the content schema's tag rule: lowercase, trim, runs of characters outside
 * [a-z0-9-] become one "-", leading "-" stripped, cut to MAX_TAG_CHARS, empty dropped; then
 * de-duplicate, sort (plain `<`) and keep the first MAX_TAGS. `dropped` counts input tags that
 * did not survive (empty, or cut by the limit); duplicates do not count.
 */
export function normalizeTags(tags: readonly string[]): NormalizedTags {
  const cleaned = tags.map(sanitizeTag).filter((tag) => tag !== "");
  const unique = [...new Set(cleaned)].sort(compareStrings);
  return {
    tags: unique.slice(0, MAX_TAGS),
    dropped: tags.length - cleaned.length + Math.max(0, unique.length - MAX_TAGS),
  };
}

export interface MemoryAttributes {
  readonly kind: MemoryKind;
  readonly tags: readonly string[];
  readonly source: MemorySource;
}

export interface IncomingAttributes {
  readonly kind?: MemoryKind; // undefined = caller did not choose a kind
  readonly tags: readonly string[]; // raw caller input; sanitized here
  readonly source: MemorySource;
}

export interface MergedAttributes extends MemoryAttributes {
  readonly droppedTags: number;
}

/**
 * kind: `next.kind` when given, else `prev.kind` (a dedup hit from a caller that set no kind
 * must not reset a deliberate one). tags: normalizeTags of the union. source: 'manual' if either
 * side is manual, else the newer side's.
 */
export function mergeAttributes(prev: MemoryAttributes, next: IncomingAttributes): MergedAttributes {
  const { tags, dropped } = normalizeTags([...prev.tags, ...next.tags]);
  const manual = prev.source === "manual" || next.source === "manual";
  return {
    kind: next.kind ?? prev.kind,
    tags,
    source: manual ? "manual" : next.source,
    droppedTags: dropped,
  };
}
