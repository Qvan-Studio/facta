import { PROMPT_MAX_RESULTS, selectPromptRecall, type VectorHit } from "@qvan-studio/facta/eval";
import type { PromptPoint } from "./report.ts";
import { countNear, gridRange } from "./stats.ts";

export type { PromptPoint } from "./report.ts";

export interface PromptCase {
  readonly relevant: ReadonlySet<string>;
  readonly matches: readonly VectorHit[]; // the nearest PROMPT_MAX_RESULTS + 1 + |relevant|
}

const MINS = gridRange(0.5, 0.95, 0.01);
const MARGINS = gridRange(0, 0.1, 0.005);
const MAX_FALSE_FIRE = 0.05;

/**
 * Positive case: the matches as returned; a fire is correct when it has a relevant memory.
 * Negative case: the same without the relevant ones; any fire is false.
 */
export function promptRates(cases: readonly PromptCase[], min: number, margin: number) {
  const options = { minSimilarity: min, margin };
  let correct = 0;
  let wrong = 0;
  for (const { relevant, matches } of cases) {
    if (selectPromptRecall(matches, options).some((m) => relevant.has(m.id))) correct += 1;
    const without = matches.filter((m) => !relevant.has(m.id)).slice(0, PROMPT_MAX_RESULTS + 1);
    if (selectPromptRecall(without, options).length > 0) wrong += 1;
  }
  const total = Math.max(1, cases.length);
  return { correctFire: correct / total, falseFire: wrong / total };
}

export function promptGrid(cases: readonly PromptCase[]): PromptPoint[] {
  return MINS.flatMap((min) => MARGINS.map((margin) => ({ min, margin, ...promptRates(cases, min, margin) })));
}

const stricter = (a: PromptPoint, b: PromptPoint): number => b.min - a.min || b.margin - a.margin;

/** Most correct fires with at most 5% false fires: a wrong memory costs more than a missed one. */
export function choosePrompt(grid: readonly PromptPoint[]): PromptPoint {
  const capped = grid.filter((p) => p.falseFire <= MAX_FALSE_FIRE);
  if (capped.length > 0) return [...capped].sort((a, b) => b.correctFire - a.correctFire || stricter(a, b))[0]!;
  return [...grid].sort((a, b) => a.falseFire - b.falseFire || b.correctFire - a.correctFire || stricter(a, b))[0]!;
}

/** Dev matches close to the floor, and gaps (among those above it) close to the margin. */
export function promptNear(cases: readonly PromptCase[], chosen: PromptPoint) {
  const lists = cases.map((c) => c.matches.map((m) => m.similarity).slice(0, PROMPT_MAX_RESULTS + 1));
  const gaps = lists.flatMap((list) => list.slice(1).flatMap((next, i) => (list[i]! >= chosen.min ? [list[i]! - next] : [])));
  return {
    promptMin: countNear(cases.flatMap((c) => c.matches.map((m) => m.similarity)), chosen.min),
    promptMargin: countNear(gaps, chosen.margin),
  };
}
