export const RRF_K = 60; // standard RRF constant (Cormack et al. 2009)
/** Starting values; tuned on the eval by #19 (not 50/50, docs/design.md "Recall"). */
export const RRF_VECTOR_WEIGHT = 0.6;
export const RRF_TEXT_WEIGHT = 0.4;

export interface RrfWeights {
  readonly vector: number;
  readonly text: number;
  readonly k: number;
}

export const DEFAULT_RRF_WEIGHTS: RrfWeights = {
  vector: RRF_VECTOR_WEIGHT,
  text: RRF_TEXT_WEIGHT,
  k: RRF_K,
};

function contribution(weight: number, k: number, rank: number | null): number {
  if (rank === null) return 0;
  if (!(rank >= 1) || !Number.isInteger(rank)) {
    throw new RangeError(`rank must be an integer >= 1, got ${rank}`);
  }
  return weight / (k + rank);
}

/** Sum over lists of weight / (k + rank); a null rank contributes 0. Ranks are 1-based. */
export function rrfScore(
  vectorRank: number | null,
  textRank: number | null,
  weights: RrfWeights = DEFAULT_RRF_WEIGHTS,
): number {
  return contribution(weights.vector, weights.k, vectorRank) + contribution(weights.text, weights.k, textRank);
}
