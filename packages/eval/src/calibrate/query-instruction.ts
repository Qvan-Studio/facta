import type { MetricPair } from "./report.ts";

export const QUERY_INSTRUCTION = "Represent this sentence for searching relevant passages: ";
const MIN_GAIN = 0.01;
const FLOAT_NOISE = 1e-12;

/** A query/document mode on the Embedder port is worth a follow-up only if both metrics gain. */
export function wantsQueryMode(without: MetricPair, withIt: MetricPair): boolean {
  const gains = [withIt.recallAt5 - without.recallAt5, withIt.mrr - without.mrr];
  return gains.every((gain) => gain >= MIN_GAIN - FLOAT_NOISE);
}
