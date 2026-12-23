import { DEFAULT_RRF_WEIGHTS, rankCandidates, type RankedCandidate } from "@qvan-studio/facta/eval";
import { scoreQuery, SEARCH_K, summarize, summarizeByType } from "../metrics.ts";
import { scopesOf, type DevData, type DevQuery } from "./dev-data.ts";
import type { DevMetrics, MetricPair } from "./report.ts";
import { STARTING } from "./starting.ts";

export interface Tuning {
  readonly vectorWeight: number;
  readonly textWeight: number;
  readonly halfLifeDays: number;
  readonly minFactor: number;
  readonly floor: number; // minVectorSimilarity
}

export const STARTING_TUNING: Tuning = {
  vectorWeight: STARTING.vectorWeight,
  textWeight: STARTING.textWeight,
  halfLifeDays: STARTING.halfLifeDays,
  minFactor: STARTING.minFactor,
  floor: STARTING.minVector,
};

function rank({ query, candidates }: DevQuery, tuning: Tuning): RankedCandidate[] {
  return rankCandidates(candidates, {
    now: Date.parse(query.now),
    currentScope: scopesOf(query)[0] ?? null,
    limit: SEARCH_K,
    weights: { vector: tuning.vectorWeight, text: tuning.textWeight, k: DEFAULT_RRF_WEIGHTS.k },
    recency: { halfLifeDays: tuning.halfLifeDays, minFactor: tuning.minFactor },
    minVectorSimilarity: tuning.floor,
  });
}

function scoresOf(data: DevData, queries: readonly DevQuery[], tuning: Tuning) {
  return queries.map((q) => ({
    questionType: q.query.questionType,
    scores: scoreQuery(q.query.relevant, rank(q, tuning).map((c) => data.evalIdOf.get(c.id)!)),
  }));
}

export function devMetrics(data: DevData, tuning: Tuning): DevMetrics {
  const scored = scoresOf(data, data.queries, tuning);
  return { overall: summarize(scored.map((s) => s.scores)), byQuestionType: summarizeByType(scored) };
}

export function metricPair(data: DevData, tuning: Tuning, queries: readonly DevQuery[] = data.queries): MetricPair {
  const { recallAt5, mrr } = summarize(scoresOf(data, queries, tuning).map((s) => s.scores));
  return { recallAt5, mrr };
}
