export const RRF_K = 60; // standard RRF constant (Cormack et al. 2009)
/*
 * Calibrated 2026-12-22 on bge-base-en-v1.5 q8 (rev 4d6cd88), see
 * packages/eval/calibration/bge-base-en-v1.5-q8-4d6cd88.json: with the recency below, dev recall@5
 * 0.664 and MRR 0.657 against 0.610 and 0.577 for 0.6/0.4. Weights of 0.1 to 0.3 are within 0.007.
 */
export const RRF_VECTOR_WEIGHT = 0.2;
export const RRF_TEXT_WEIGHT = 0.8;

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
