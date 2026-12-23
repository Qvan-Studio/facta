import { PAIR_LABELS, PAIRS_FILE, type Pair, type PairLabel } from "./pair-set.ts";
import type { PairsSection } from "./report.ts";
import { STARTING } from "./starting.ts";
import { countNear, dot, gridRange, percentiles } from "./stats.ts";

export interface ScoredPair {
  readonly label: PairLabel;
  readonly similarity: number;
}

type Embed = (texts: readonly string[]) => Promise<readonly Float32Array[]>;

/** One text per call, as `remember` embeds: a q8 vector can depend on what shares its batch. */
export async function scorePairs(embed: Embed, pairs: readonly Pair[]): Promise<ScoredPair[]> {
  const one = async (text: string) => (await embed([text]))[0]!;
  const scored: ScoredPair[] = [];
  for (const { a, b, label } of pairs) scored.push({ label, similarity: dot(await one(a), await one(b)) });
  return scored;
}

const DEDUP_STEPS_PER_UNIT = 200; // the 0.005 grid

/** The first 0.005 grid value above every pair that must not be merged: a false merge loses a fact. */
export function dedupThreshold(dev: readonly ScoredPair[]): number {
  const highest = Math.max(...dev.filter((p) => p.label !== "duplicate").map((p) => p.similarity));
  if (!Number.isFinite(highest)) throw new Error("No pair that must not be merged, so no dedup threshold");
  let step = Math.floor(highest * DEDUP_STEPS_PER_UNIT);
  while (step / DEDUP_STEPS_PER_UNIT <= highest) step += 1;
  return step / DEDUP_STEPS_PER_UNIT;
}

function f1(dev: readonly ScoredPair[], threshold: number): number {
  const flagged = dev.filter((p) => p.similarity >= threshold);
  const hits = flagged.filter((p) => p.label !== "unrelated").length;
  const positives = dev.filter((p) => p.label !== "unrelated").length;
  return hits === 0 ? 0 : (2 * hits) / (flagged.length + positives);
}

/** Best F1 on the 0.01 grid below `dedup`; a tie goes to the value closest to the starting one. */
export function relatedThreshold(dev: readonly ScoredPair[], dedup: number): number {
  const grid = gridRange(0, 1, 0.01).filter((t) => t < dedup);
  const distance = (t: number) => Math.round(Math.abs(t - STARTING.related) * 100);
  const points = grid.map((t) => ({ t, score: f1(dev, t) }));
  return points.sort((a, b) => b.score - a.score || distance(a.t) - distance(b.t) || b.t - a.t)[0]!.t;
}

const share = (list: readonly ScoredPair[], keep: (p: ScoredPair) => boolean): number =>
  list.length === 0 ? 0 : list.filter(keep).length / list.length;

function byLabel<T>(dev: readonly ScoredPair[], of: (similarities: number[]) => T): Record<string, T> {
  return Object.fromEntries(PAIR_LABELS.map((label) => [label, of(dev.filter((p) => p.label === label).map((p) => p.similarity))]));
}

export function pairsSection(dev: readonly ScoredPair[], test: readonly ScoredPair[], sha256: string) {
  const dedup = dedupThreshold(dev);
  const related = relatedThreshold(dev, dedup);
  const duplicates = (list: readonly ScoredPair[]) => list.filter((p) => p.label === "duplicate");
  const merged = (p: ScoredPair) => p.similarity >= dedup;
  const similarities = dev.map((p) => p.similarity);
  const section: PairsSection = {
    file: PAIRS_FILE,
    sha256,
    devCounts: byLabel(dev, (s) => s.length),
    percentiles: byLabel(dev, percentiles),
    devRange: byLabel(dev, (s) => ({ min: Math.min(...s), max: Math.max(...s) })),
    chosen: { dedup, related },
    dupRecall: { dev: share(duplicates(dev), merged), test: share(duplicates(test), merged) },
    testFalseMerges: test.filter((p) => p.label !== "duplicate" && merged(p)).length,
  };
  return { section, near: { dedup: countNear(similarities, dedup), related: countNear(similarities, related) } };
}
