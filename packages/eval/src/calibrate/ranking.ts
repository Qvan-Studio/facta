import type { RankingPoint } from "./report.ts";
import { STARTING } from "./starting.ts";
import { gridRange } from "./stats.ts";

export type { RankingPoint } from "./report.ts";

export interface RankingChoice {
  readonly w: number; // vector weight; the text weight is 1 - w
  readonly halfLifeDays: number;
  readonly minFactor: number;
}

const WEIGHTS = gridRange(0, 1, 0.1);
const HALF_LIVES = [7, 14, 30, 60, 90, 180, 365, 730];
const MIN_FACTORS = [0.25, 0.5, 0.75, 1];
const WINDOW = 0.002;
const FLOAT_NOISE = 1e-12;

export const textWeightFor = (w: number): number => Math.round((1 - w) * 10) / 10;

export function rankingGrid(): RankingChoice[] {
  return WEIGHTS.flatMap((w) =>
    HALF_LIVES.flatMap((halfLifeDays) => MIN_FACTORS.map((minFactor) => ({ w, halfLifeDays, minFactor }))),
  );
}

const objective = (p: RankingPoint): number => (p.recallAt5 + p.mrr) / 2;

/** RRF_VECTOR_WEIGHT and RRF_TEXT_WEIGHT are two constants, though they move together. */
function changedConstants(p: RankingChoice): number {
  const weights = p.w === STARTING.vectorWeight ? 0 : 2;
  return weights + Number(p.halfLifeDays !== STARTING.halfLifeDays) + Number(p.minFactor !== STARTING.minFactor);
}

/** Grid steps from the starting values: the constants have different units. */
function stepsFromStart(p: RankingChoice): number {
  const steps = (grid: readonly number[], value: number, start: number) => Math.abs(grid.indexOf(value) - grid.indexOf(start));
  return (
    steps(WEIGHTS, p.w, STARTING.vectorWeight) +
    steps(HALF_LIVES, p.halfLifeDays, STARTING.halfLifeDays) +
    steps(MIN_FACTORS, p.minFactor, STARTING.minFactor)
  );
}

/** Among the points within 0.002 of the best, the one closest to the starting values. */
export function chooseRanking(points: readonly RankingPoint[]): RankingPoint {
  const best = Math.max(...points.map(objective));
  return points
    .filter((p) => objective(p) >= best - WINDOW - FLOAT_NOISE)
    .sort(
      (a, b) =>
        changedConstants(a) - changedConstants(b) || stepsFromStart(a) - stepsFromStart(b) || objective(b) - objective(a),
    )[0]!;
}
