export const RECALL_K = 5;
export const SEARCH_K = 10;

export interface QueryScores {
  recallAt5: number;
  recallAnyAt5: number;
  recallAllAt5: number;
  mrr: number;
}

export interface MetricSummary extends QueryScores {
  queries: number;
}

/** Scores one query. `top` is the result ids mapped back to evalIds, best first. */
export function scoreQuery(relevant: readonly string[], top: readonly string[]): QueryScores {
  const wanted = new Set(relevant);
  const inTopK = new Set(top.slice(0, RECALL_K).filter((id) => wanted.has(id)));
  const firstHit = top.slice(0, SEARCH_K).findIndex((id) => wanted.has(id));
  return {
    recallAt5: wanted.size === 0 ? 0 : inTopK.size / wanted.size,
    recallAnyAt5: inTopK.size > 0 ? 1 : 0,
    recallAllAt5: wanted.size > 0 && inTopK.size === wanted.size ? 1 : 0,
    mrr: firstHit === -1 ? 0 : 1 / (firstHit + 1),
  };
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, v) => sum + v, 0) / values.length;
}

export function summarize(scores: readonly QueryScores[]): MetricSummary {
  return {
    queries: scores.length,
    recallAt5: mean(scores.map((s) => s.recallAt5)),
    recallAnyAt5: mean(scores.map((s) => s.recallAnyAt5)),
    recallAllAt5: mean(scores.map((s) => s.recallAllAt5)),
    mrr: mean(scores.map((s) => s.mrr)),
  };
}

/** Groups scores by question type (keys sorted) and summarizes each group. */
export function summarizeByType(
  entries: readonly { questionType: string; scores: QueryScores }[],
): Record<string, MetricSummary> {
  const groups = new Map<string, QueryScores[]>();
  for (const { questionType, scores } of entries) {
    groups.set(questionType, [...(groups.get(questionType) ?? []), scores]);
  }
  return Object.fromEntries([...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, summarize(v)]));
}
