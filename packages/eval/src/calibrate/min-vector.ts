import type { VectorHit } from "@qvan-studio/facta/eval";
import type { MetricPair, MinVectorSection } from "./report.ts";
import { countNear, dot, gridRange, histogram, percentiles } from "./stats.ts";

export const COINCIDENTAL_PER_QUERY = 20;
export const NO_FLOOR = -1;
const FLOORS = gridRange(0.3, 0.9, 0.01);
const HISTOGRAM_EDGES = gridRange(0, 1, 0.05); // 20 bins; values outside go to the end bins

/** Dev recall@5 and MRR with the vector floor at `floor`. */
export type EvaluateFloor = (floor: number) => MetricPair;

function preserving(evaluate: EvaluateFloor): number[] {
  const open = evaluate(NO_FLOOR);
  return FLOORS.filter((floor) => {
    const { recallAt5, mrr } = evaluate(floor);
    return recallAt5 === open.recallAt5 && mrr === open.mrr;
  });
}

/** The largest floor that costs nothing: it is there for noise when nothing matches. */
export function chooseFloor(evaluate: EvaluateFloor): number {
  const best = preserving(evaluate).at(-1);
  if (best === undefined) throw new Error(`Even a floor of ${FLOORS[0]} costs dev recall@5 or MRR`);
  return best;
}

/** Keeps `chosen` unless the tuned ranking loses recall with it; then lowers it until it does not. */
export function floorAfterRanking(chosen: number, evaluate: EvaluateFloor): number {
  const keeping = preserving(evaluate);
  if (keeping.includes(chosen)) return chosen;
  const lower = keeping.filter((floor) => floor < chosen).at(-1);
  if (lower === undefined) throw new Error(`No floor up to ${chosen} keeps dev recall after ranking`);
  return lower;
}

export interface SimilarityInput {
  readonly vector: Float32Array;
  readonly relevant: ReadonlySet<string>;
  readonly nearest: readonly VectorHit[];
  readonly relevantVectors: ReadonlyMap<string, Float32Array>; // for those outside `nearest`
}

export function trueAndCoincidental({ vector, relevant, nearest, relevantVectors }: SimilarityInput) {
  const found = new Map(nearest.map((hit) => [hit.id, hit.similarity]));
  let outside = 0;
  const trueSims = [...relevant].map((id) => {
    const similarity = found.get(id);
    if (similarity !== undefined) return similarity;
    const own = relevantVectors.get(id);
    if (own === undefined) throw new Error(`No similarity for relevant memory ${id}`);
    outside += 1;
    return dot(vector, own);
  });
  const coincidental = nearest
    .filter((hit) => !relevant.has(hit.id))
    .slice(0, COINCIDENTAL_PER_QUERY)
    .map((hit) => hit.similarity);
  return { trueSims, coincidental, outside };
}

export function minVectorSection(
  perQuery: readonly ReturnType<typeof trueAndCoincidental>[],
  chosen: number,
  afterRanking: number,
) {
  const trueSims = perQuery.flatMap((q) => q.trueSims);
  const coincidental = perQuery.flatMap((q) => q.coincidental);
  const section: MinVectorSection = {
    trueSims: percentiles(trueSims),
    coincidentalSims: percentiles(coincidental),
    histograms: {
      edges: HISTOGRAM_EDGES,
      true: histogram(trueSims, HISTOGRAM_EDGES),
      coincidental: histogram(coincidental, HISTOGRAM_EDGES),
    },
    trueOutsideNearest: perQuery.reduce((sum, q) => sum + q.outside, 0),
    chosen,
    afterRanking,
  };
  return { section, near: countNear([...trueSims, ...coincidental], afterRanking) };
}
