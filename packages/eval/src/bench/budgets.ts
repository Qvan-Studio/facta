/** docs/design.md "Success criteria": hybrid search + ranking at 10,000 memories, p95 < 50 ms. */
export const SEARCH_RANK_P95_BUDGET_MS = 50;
/** docs/design.md "Success criteria": query embedding p95 < 150 ms. */
export const QUERY_EMBED_P95_BUDGET_MS = 150;
export const BENCH_CORPUS_SIZE = 10_000;
export const BENCH_DIMS = 768; // bge-base-en-v1.5
export const BENCH_SEED = 20261215;
export const BENCH_NOW = "2026-01-01T00:00:00.000Z";
export const SEARCH_K = 10;
export const SEARCH_QUERY_COUNT = 200;
export const SEARCH_WARMUP = 20;
export const SEARCH_ROUNDS = 3; // 600 timed samples
export const EMBED_QUERY_COUNT = 100;
export const EMBED_WARMUP = 5;
