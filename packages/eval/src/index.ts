// Recall-quality eval (#4).
export type { EvalBackend, EvalDataset, EvalMemory, EvalQuery, EvalSearchQuery } from "./backend.ts";
export { BACKENDS } from "./backends/index.ts";
export { createBm25Backend, type Bm25Options } from "./backends/bm25.ts";
export { createFactaBackend, type FactaBackendOptions } from "./backends/facta.ts";
export { RECALL_K, SEARCH_K, scoreQuery, summarize, type MetricSummary, type QueryScores } from "./metrics.ts";
export type { DatasetMeta, EvalReport } from "./report.ts";
export { EvalHarnessError, runEval, type RunOptions } from "./run.ts";
export { SPLIT_VERSION, splitQueries, type SplitMeta } from "./split.ts";

// Latency bench (#5). Its k is exported as BENCH_SEARCH_K so it does not collide with the eval's SEARCH_K.
export {
  BENCH_CORPUS_SIZE,
  BENCH_DIMS,
  BENCH_NOW,
  BENCH_SEED,
  EMBED_QUERY_COUNT,
  EMBED_WARMUP,
  QUERY_EMBED_P95_BUDGET_MS,
  SEARCH_K as BENCH_SEARCH_K,
  SEARCH_QUERY_COUNT,
  SEARCH_RANK_P95_BUDGET_MS,
  SEARCH_ROUNDS,
  SEARCH_WARMUP,
} from "./bench/budgets.ts";
export { generateCorpus } from "./bench/corpus.ts";
export type { BenchCorpus, CorpusOptions } from "./bench/corpus.ts";
export { percentile, summarizeLatencies } from "./bench/percentile.ts";
export type { LatencyStats } from "./bench/percentile.ts";
export { buildReport, evaluateBudgets, renderMarkdown } from "./bench/report.ts";
export type { BenchReport, LatencySummary, ReportInput } from "./bench/report.ts";
export { BenchHarnessError, benchEmbed, benchSearch } from "./bench/run-bench.ts";
export type { Clock, EmbedResult, SearchResult } from "./bench/run-bench.ts";
export type { BenchBackend, BenchEmbedder, BenchMemory, BenchQuery } from "./bench/types.ts";
export { BENCH_BACKENDS, BENCH_EMBEDDERS } from "./bench/backends/index.ts";

export { mulberry32 } from "./shared/rng.ts";
