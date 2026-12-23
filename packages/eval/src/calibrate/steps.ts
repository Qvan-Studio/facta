import { PROMPT_MAX_RESULTS, type EvalStack } from "@qvan-studio/facta/eval";
import { embedOne, scopesOf, type DevData, type DevQuery } from "./dev-data.ts";
import { devMetrics, metricPair, STARTING_TUNING, type Tuning } from "./dev-metrics.ts";
import { chooseFloor, floorAfterRanking, minVectorSection, trueAndCoincidental } from "./min-vector.ts";
import { choosePrompt, promptGrid, promptNear, type PromptCase } from "./prompt.ts";
import { QUERY_INSTRUCTION } from "./query-instruction.ts";
import { chooseRanking, rankingGrid, textWeightFor } from "./ranking.ts";
import type { CalibrationReport, RankingPoint } from "./report.ts";

/* The steps that need the store. Each takes what the earlier ones chose. */

const MAX_NEAREST = 200; // the store's largest k

async function similaritiesOf(stack: EvalStack, data: DevData) {
  const vectors = new Map<string, Float32Array>();
  const perQuery = [];
  for (const { query, vector, relevant } of data.queries) {
    const nearest = await stack.nearest(vector, scopesOf(query), MAX_NEAREST);
    const found = new Set(nearest.map((hit) => hit.id));
    for (const id of relevant) {
      if (!found.has(id) && !vectors.has(id)) vectors.set(id, await embedOne(stack, data.versionTexts.get(id)!));
    }
    perQuery.push(trueAndCoincidental({ vector, relevant, nearest, relevantVectors: vectors }));
  }
  return perQuery;
}

function sweep(data: DevData, floor: number): RankingPoint[] {
  return rankingGrid().map(({ w, halfLifeDays, minFactor }) => {
    const tuning = { vectorWeight: w, textWeight: textWeightFor(w), halfLifeDays, minFactor, floor };
    return { w, halfLifeDays, minFactor, ...metricPair(data, tuning) };
  });
}

/** Steps 2 and 3: the floor, the weights and recency, then the floor again under them. */
export async function floorAndRanking(stack: EvalStack, data: DevData) {
  const at = (tuning: Tuning) => (floor: number) => metricPair(data, { ...tuning, floor });
  const floor = chooseFloor(at(STARTING_TUNING));
  const grid = sweep(data, floor);
  const best = chooseRanking(grid);
  const weights = { vectorWeight: best.w, textWeight: textWeightFor(best.w) };
  const ranked = { ...weights, halfLifeDays: best.halfLifeDays, minFactor: best.minFactor };
  const after = floorAfterRanking(floor, at({ ...ranked, floor }));
  const minVector = minVectorSection(await similaritiesOf(stack, data), floor, after);
  return { minVector, ranking: { grid, chosen: ranked }, tuning: { ...ranked, floor: after } satisfies Tuning };
}

async function promptCases(stack: EvalStack, queries: readonly DevQuery[]): Promise<PromptCase[]> {
  const cases: PromptCase[] = [];
  for (const { query, vector, relevant } of queries) {
    const matches = await stack.nearest(vector, scopesOf(query), PROMPT_MAX_RESULTS + 1 + relevant.size);
    cases.push({ relevant, matches });
  }
  return cases;
}

/** Step 4. */
export async function promptStep(stack: EvalStack, data: DevData) {
  const cases = await promptCases(stack, data.queries);
  const grid = promptGrid(cases);
  const chosen = choosePrompt(grid);
  return { section: { grid, chosen }, near: promptNear(cases, chosen) };
}

/** Step 5: only the query vectors change; keywords still get the question. */
export async function queryInstructionStep(
  stack: EvalStack,
  data: DevData,
  tuning: Tuning,
): Promise<CalibrationReport["queryInstruction"]> {
  const prefixed: DevQuery[] = [];
  for (const dev of data.queries) {
    const vector = await embedOne(stack, QUERY_INSTRUCTION + dev.query.text);
    const candidates = await stack.candidates({ text: dev.query.text, vector, scopes: scopesOf(dev.query) });
    prefixed.push({ ...dev, vector, candidates });
  }
  return { without: metricPair(data, tuning), with: metricPair(data, tuning, prefixed) };
}

export function comparedMetrics(data: DevData, tuning: Tuning) {
  return { starting: devMetrics(data, STARTING_TUNING), chosen: devMetrics(data, tuning) };
}
