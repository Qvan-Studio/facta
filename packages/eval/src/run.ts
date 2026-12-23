import type { EvalBackend, EvalDataset, EvalQuery } from "./backend.ts";
import { RECALL_K, SEARCH_K, scoreQuery, summarize, summarizeByType, type QueryScores } from "./metrics.ts";
import type { DatasetMeta, EvalReport } from "./report.ts";
import type { SplitMeta } from "./split.ts";

export interface RunOptions {
  perQuery?: boolean;
  /** Resolved by the CLI (env or git); the harness does no I/O. */
  gitSha?: string | null;
  /** How long derivation took, measured by the caller. */
  deriveMs?: number;
  /** Set when `dataset.queries` is one half of the split; `meta` still describes the whole dataset. */
  split?: SplitMeta;
  /** The machine, read by the CLI. */
  environment?: NonNullable<EvalReport["environment"]>;
}

/** A backend broke the contract. Never turned into a zero score. */
export class EvalHarnessError extends Error {
  override readonly name = "EvalHarnessError";
}

const elapsed = (start: number): number => performance.now() - start;

function invertIdMap(dataset: EvalDataset, idMap: ReadonlyMap<string, string>): Map<string, string> {
  if (idMap.size !== dataset.memories.length) {
    throw new EvalHarnessError(`bulkLoad id map has ${idMap.size} entries, expected ${dataset.memories.length}`);
  }
  const inverse = new Map<string, string>();
  for (const memory of dataset.memories) {
    const backendId = idMap.get(memory.evalId);
    if (backendId === undefined) throw new EvalHarnessError(`bulkLoad id map is missing memory ${memory.evalId}`);
    if (inverse.has(backendId)) {
      throw new EvalHarnessError(`bulkLoad backend ids are not unique: ${backendId} (memory ${memory.evalId})`);
    }
    inverse.set(backendId, memory.evalId);
  }
  return inverse;
}

function toEvalIds(query: EvalQuery, ids: readonly string[], inverse: ReadonlyMap<string, string>): string[] {
  if (ids.length > SEARCH_K) {
    throw new EvalHarnessError(`query ${query.queryId} returned ${ids.length} ids, more than k=${SEARCH_K}`);
  }
  const seen = new Set<string>();
  return ids.map((id) => {
    const evalId = inverse.get(id);
    if (evalId === undefined) throw new EvalHarnessError(`query ${query.queryId} returned unknown id ${id}`);
    if (seen.has(id)) throw new EvalHarnessError(`query ${query.queryId} returned duplicate id ${id}`);
    seen.add(id);
    return evalId;
  });
}

function percentile95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)] as number;
}

interface QueryResult {
  query: EvalQuery;
  top: string[];
  scores: QueryScores;
}

async function searchAll(
  backend: EvalBackend,
  dataset: EvalDataset,
  inverse: ReadonlyMap<string, string>,
): Promise<{ results: QueryResult[]; durations: number[] }> {
  const results: QueryResult[] = [];
  const durations: number[] = [];
  for (const query of dataset.queries) {
    const start = performance.now();
    const ids = await backend.search({ text: query.text, scopes: query.scopes, now: query.now }, SEARCH_K);
    durations.push(elapsed(start));
    const top = toEvalIds(query, ids, inverse);
    results.push({ query, top, scores: scoreQuery(query.relevant, top) });
  }
  return { results, durations };
}

export async function runEval(
  backend: EvalBackend,
  dataset: EvalDataset,
  meta: DatasetMeta,
  options: RunOptions = {},
): Promise<EvalReport> {
  try {
    const loadStart = performance.now();
    const idMap = await backend.bulkLoad(dataset.memories);
    const bulkLoad = elapsed(loadStart);
    const inverse = invertIdMap(dataset, idMap);
    const { results, durations } = await searchAll(backend, dataset, inverse);
    const report: EvalReport = {
      schema: "facta-eval-report/v1",
      createdAt: new Date().toISOString(),
      gitSha: options.gitSha ?? null,
      dataset: meta,
      backend: { name: backend.name },
      params: { recallK: RECALL_K, searchK: SEARCH_K },
      ...(options.split === undefined ? {} : { split: options.split }),
      ...(options.environment === undefined ? {} : { environment: options.environment }),
      metrics: {
        overall: summarize(results.map((r) => r.scores)),
        byQuestionType: summarizeByType(results.map((r) => ({ questionType: r.query.questionType, scores: r.scores }))),
      },
      timingMs: {
        derive: options.deriveMs ?? 0,
        bulkLoad,
        searchTotal: durations.reduce((sum, d) => sum + d, 0),
        searchP95: percentile95(durations),
      },
    };
    if (options.perQuery !== true) return report;
    return {
      ...report,
      perQuery: results.map((r) => ({
        queryId: r.query.queryId,
        questionType: r.query.questionType,
        scores: r.scores,
        top: r.top,
      })),
    };
  } finally {
    await backend.close();
  }
}
