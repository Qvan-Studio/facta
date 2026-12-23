import { QUERY_EMBED_P95_BUDGET_MS, SEARCH_RANK_P95_BUDGET_MS } from "./budgets.ts";
import type { BenchCorpus, CorpusOptions } from "./corpus.ts";
import type { LatencyStats } from "./percentile.ts";
import type { EmbedResult, SearchResult } from "./run-bench.ts";

export type LatencySummary = LatencyStats;

export interface BenchReport {
  schema: "facta-bench-report/v1";
  createdAt: string;
  gitSha: string | null;
  environment: {
    platform: string;
    arch: string;
    cpuModel: string;
    cpuCount: number;
    totalMemoryBytes: number;
    node: string;
    runnerOs: string | null;
  };
  corpus: { size: number; seed: number; dims: number; searchQueries: number; embedTexts: number; sha256: string };
  search: LatencySummary & {
    attempts: readonly LatencySummary[];
    backend: string;
    k: number;
    warmup: number;
    loadMs: number;
    budgetP95Ms: number;
    withinBudget: boolean;
  };
  embed: LatencySummary & { attempts: readonly LatencySummary[]; embedder: string; warmup: number; budgetP95Ms: number; withinBudget: boolean };
}

export interface ReportInput {
  readonly createdAt: string;
  readonly gitSha: string | null;
  readonly environment: BenchReport["environment"];
  readonly options: CorpusOptions;
  readonly corpus: BenchCorpus;
  readonly search: SearchResult;
  readonly embed: EmbedResult;
}

/** Pure. Never records a host name, user name or path. The budget comparison is strict: p95 < budget. */
export function buildReport(input: ReportInput): BenchReport {
  const { options, corpus, search, embed } = input;
  return {
    schema: "facta-bench-report/v1",
    createdAt: input.createdAt,
    gitSha: input.gitSha,
    environment: input.environment,
    corpus: {
      size: options.size,
      seed: options.seed,
      dims: options.dims,
      searchQueries: corpus.searchQueries.length,
      embedTexts: corpus.embedTexts.length,
      sha256: corpus.sha256,
    },
    search: { ...search, budgetP95Ms: SEARCH_RANK_P95_BUDGET_MS, withinBudget: search.p95Ms < SEARCH_RANK_P95_BUDGET_MS },
    embed: { ...embed, budgetP95Ms: QUERY_EMBED_P95_BUDGET_MS, withinBudget: embed.p95Ms < QUERY_EMBED_P95_BUDGET_MS },
  };
}

/** Recomputes from p95 and the budget; does not trust the stored withinBudget flags. */
export function evaluateBudgets(report: BenchReport): { ok: boolean; failures: string[] } {
  const failures: string[] = [];
  const { search, embed } = report;
  if (!(search.p95Ms < search.budgetP95Ms)) {
    failures.push(`search+rank p95 ${search.p95Ms.toFixed(2)} ms is not under ${search.budgetP95Ms} ms`);
  }
  if (!(embed.p95Ms < embed.budgetP95Ms)) {
    failures.push(`query embed p95 ${embed.p95Ms.toFixed(2)} ms is not under ${embed.budgetP95Ms} ms`);
  }
  return { ok: failures.length === 0, failures };
}

function row(path: string, s: LatencySummary & { budgetP95Ms: number }): string {
  const ok = s.p95Ms < s.budgetP95Ms ? "yes" : "NO";
  const [p50, p95, p99, max] = [s.p50Ms, s.p95Ms, s.p99Ms, s.maxMs].map((v) => v.toFixed(2));
  return `| ${path} | ${p50} | ${p95} | ${p99} | ${max} | ${s.budgetP95Ms} | ${ok} |`;
}

function retried(path: string, attempts: readonly LatencySummary[]): string[] {
  if (attempts.length < 2) return [];
  return [`${path} re-measured, p95 of each attempt in ms: ${attempts.map((a) => a.p95Ms.toFixed(2)).join(", ")}`, ""];
}

/** One table: path, p50, p95, p99, max (all ms), p95 budget, within budget. */
export function renderMarkdown(report: BenchReport): string {
  const { search, embed, corpus } = report;
  return [
    `### Latency bench (${corpus.size} memories, ${search.backend} + ${embed.embedder})`,
    "",
    "| path | p50 ms | p95 ms | p99 ms | max ms | p95 budget ms | ok |",
    "| --- | ---: | ---: | ---: | ---: | ---: | :---: |",
    row("search+rank", search),
    row("query embed", embed),
    "",
    ...retried("search+rank", search.attempts),
    ...retried("query embed", embed.attempts),
  ].join("\n");
}
