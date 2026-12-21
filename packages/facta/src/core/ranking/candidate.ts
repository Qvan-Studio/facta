import type { MemoryScope } from "../op/types.ts";

/*
 * Structural input types, declared here so ranking does not import the Store port
 * (core/ports/**). The port's StoreCandidate and UsageStats are assignable to them; that is held
 * by test/core/ranking/port-compat.test.ts.
 */

/** What the store knows about a candidate (docs/design.md, "Layers and boundaries"). */
export interface CandidateBase {
  readonly id: string; // memory version id (a head)
  readonly scope: MemoryScope;
  readonly pinned: boolean;
  readonly createdAt: number; // epoch ms
  readonly vectorRank: number | null; // 1-based; null = not in vector results
  readonly vectorSimilarity: number | null; // cosine in [-1, 1]
  readonly textRank: number | null; // 1-based BM25 rank; null = no keyword hit
}

/** Device-local usage; fields beyond these are ignored. */
export interface UsageStats {
  readonly useCount: number;
  readonly lastUsedAt: number | null;
  readonly lastSurfacedAt: number | null;
}

export interface Candidate extends CandidateBase {
  readonly useCount: number;
  readonly lastActiveAt: number; // lastUsedAt ?? createdAt
}

/**
 * `lastSurfacedAt` is deliberately not copied: surfacing in a hook never changes recency
 * (docs/design.md, "Recall").
 */
export function toCandidate(base: CandidateBase, usage: UsageStats | undefined): Candidate {
  return {
    ...base,
    useCount: usage?.useCount ?? 0,
    lastActiveAt: usage?.lastUsedAt ?? base.createdAt,
  };
}
