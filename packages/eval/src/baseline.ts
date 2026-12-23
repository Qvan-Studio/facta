import { z } from "zod";
import type { EvalReport } from "./report.ts";

/*
 * The baseline CI defends (docs/design.md, "Success criteria"). Pure: the CLI does the I/O.
 * Raising it is always a deliberate change; nothing here rewrites it.
 */

const RE_RECORD =
  "the baseline was recorded for a different dataset/model/split; re-record it as packages/eval/README.md describes, in the same PR, and explain why in the PR description";
/** Float noise between a mean and the same mean computed from other per-query values. */
const EPSILON = 1e-12;
const METRICS = ["recallAt5", "mrr"] as const;

const count = z.int().min(1);
const ratio = z.number().min(0).max(1);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const metricsOf = z.strictObject({ queries: count, recallAt5: ratio, mrr: ratio });

export const baselineSchema = z.strictObject({
  schema: z.literal("facta-eval-baseline/v1"),
  recordedAt: z.iso.datetime(),
  gitSha: z.string().nullable(),
  backend: z.string().min(1),
  embedderFingerprint: z.string().min(1),
  dataset: z.strictObject({ name: z.string(), revision: z.string(), derivedSha256: sha256, seed: z.int() }),
  split: z.strictObject({ version: z.string(), devQueries: count, testQueries: count, testIdsSha256: sha256 }),
  metrics: z.strictObject({ test: metricsOf, dev: metricsOf }),
  tolerance: z.strictObject({ recallAt5: ratio, mrr: ratio }),
});

export type Baseline = z.infer<typeof baselineSchema>;

export interface ComparisonRow {
  readonly metric: (typeof METRICS)[number];
  readonly baseline: number;
  readonly current: number;
  readonly delta: number;
  readonly tolerance: number;
}

export interface Comparison {
  readonly ok: boolean;
  readonly rows: readonly ComparisonRow[];
  readonly failures: readonly string[];
}

function mismatches(report: EvalReport, baseline: Baseline, fingerprint: string): string[] {
  if (report.split?.name !== "test") return ["only a report of the test split can be compared with the baseline"];
  const changed = [
    ["dataset", report.dataset.derivedSha256 !== baseline.dataset.derivedSha256],
    ["embedder fingerprint", fingerprint !== baseline.embedderFingerprint],
    ["split version", report.split.version !== baseline.split.version],
    ["set of test questions", report.split.idsSha256 !== baseline.split.testIdsSha256],
  ] as const;
  return changed.filter(([, differs]) => differs).map(([what]) => `${what} differs: ${RE_RECORD}`);
}

export function compareToBaseline(report: EvalReport, baseline: Baseline, fingerprint: string): Comparison {
  const rows = METRICS.map((metric) => {
    const [before, current] = [baseline.metrics.test[metric], report.metrics.overall[metric]];
    return { metric, baseline: before, current, delta: current - before, tolerance: baseline.tolerance[metric] };
  });
  const regressions = rows
    .filter((r) => r.current < r.baseline - r.tolerance - EPSILON)
    .map((r) => `${r.metric} ${r.current.toFixed(4)} is below the baseline ${r.baseline.toFixed(4)} minus ${r.tolerance.toFixed(4)}`);
  const failures = [...mismatches(report, baseline, fingerprint), ...regressions];
  return { ok: failures.length === 0, rows, failures };
}

export function renderComparison({ rows, failures }: Comparison): string {
  const improved = rows.filter((r) => r.delta > r.tolerance + EPSILON).map((r) => r.metric);
  return [
    "## Baseline comparison",
    "",
    "| metric | baseline | current | delta | tolerance |",
    "|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.metric} | ${[r.baseline, r.current, r.delta, r.tolerance].map((v) => v.toFixed(4)).join(" | ")} |`),
    "",
    ...failures.map((failure) => `FAIL: ${failure}`),
    ...(improved.length === 0 ? [] : [`${improved.join(" and ")} improved by more than the tolerance: consider re-recording the baseline`]),
    "",
  ].join("\n");
}

function splitOf(report: EvalReport, name: "dev" | "test") {
  if (report.split?.name !== name) throw new Error(`Expected a report of the ${name} split, got ${report.split?.name ?? "all"}`);
  return report.split;
}

export function toBaseline(testReport: EvalReport, devReport: EvalReport, fingerprint: string): Baseline {
  const [test, dev] = [splitOf(testReport, "test"), splitOf(devReport, "dev")];
  const { name, revision, derivedSha256, seed } = testReport.dataset;
  if (devReport.dataset.derivedSha256 !== derivedSha256 || devReport.backend.name !== testReport.backend.name) {
    throw new Error("The dev and test reports are not of the same dataset and backend");
  }
  const pick = ({ metrics }: EvalReport) => {
    const { queries, recallAt5, mrr } = metrics.overall;
    return { queries, recallAt5, mrr };
  };
  return baselineSchema.parse({
    schema: "facta-eval-baseline/v1",
    recordedAt: testReport.createdAt,
    gitSha: testReport.gitSha,
    backend: testReport.backend.name,
    embedderFingerprint: fingerprint,
    dataset: { name, revision, derivedSha256, seed },
    split: { version: test.version, devQueries: dev.queries, testQueries: test.queries, testIdsSha256: test.idsSha256 },
    metrics: { test: pick(testReport), dev: pick(devReport) },
    tolerance: { recallAt5: 1 / test.queries, mrr: 1 / test.queries },
  });
}
