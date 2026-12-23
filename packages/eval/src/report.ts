import type { BenchReport } from "./bench/report.ts";
import type { MetricSummary, QueryScores } from "./metrics.ts";
import type { SplitMeta } from "./split.ts";

export interface DatasetMeta {
  name: "longmemeval_s_cleaned";
  revision: string;
  fileSha256: string;
  derivedSha256: string;
  seed: number;
  memories: number;
  evidenceMemories: number;
  queries: number;
  excludedAbstention: number;
}

export interface EvalReport {
  schema: "facta-eval-report/v1";
  createdAt: string;
  gitSha: string | null;
  dataset: DatasetMeta;
  backend: { name: string };
  params: { recallK: 5; searchK: 10 };
  split?: SplitMeta; // absent: every query ran
  environment?: BenchReport["environment"]; // q8 results differ by CPU; no host name, user or path
  metrics: { overall: MetricSummary; byQuestionType: Record<string, MetricSummary> };
  timingMs: { derive: number; bulkLoad: number; searchTotal: number; searchP95: number };
  perQuery?: { queryId: string; questionType: string; scores: QueryScores; top: string[] }[];
}

const DECIMALS = 4;

function row(label: string, m: MetricSummary): string {
  const cells = [m.recallAt5, m.recallAnyAt5, m.recallAllAt5, m.mrr].map((v) => v.toFixed(DECIMALS));
  return `| ${label} | ${m.queries} | ${cells.join(" | ")} |`;
}

/** Short Markdown summary for stdout. The report JSON keeps the unrounded numbers. */
export function renderMarkdown(report: EvalReport): string {
  const { dataset, metrics, split } = report;
  const part = split === undefined ? [] : [`Split ${split.name} (${split.version}): ${split.queries} of ${dataset.queries} queries`, ""];
  return [
    `## LongMemEval recall: ${report.backend.name}`,
    "",
    `Dataset ${dataset.name} @ ${dataset.revision} (${dataset.memories} memories, ${dataset.queries} queries, seed ${dataset.seed})`,
    "",
    ...part,
    "| question type | queries | recall@5 | recall_any@5 | recall_all@5 | MRR |",
    "|---|---|---|---|---|---|",
    row("overall", metrics.overall),
    ...Object.entries(metrics.byQuestionType).map(([type, m]) => row(type, m)),
    "",
  ].join("\n");
}
