import { z } from "zod";

/* The calibration file: numbers and ids only, never dataset text or a local path. */

const ratio = z.number().min(0).max(1);
const similarity = z.number().min(-1.000001).max(1.000001);
const count = z.int().min(0);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const percentilesSchema = z.strictObject({
  p1: similarity,
  p5: similarity,
  p25: similarity,
  p50: similarity,
  p75: similarity,
  p95: similarity,
  p99: similarity,
});
const metricPair = z.strictObject({ recallAt5: ratio, mrr: ratio });
const summary = z.strictObject({ queries: count, recallAt5: ratio, recallAnyAt5: ratio, recallAllAt5: ratio, mrr: ratio });
const metrics = z.strictObject({ overall: summary, byQuestionType: z.record(z.string(), summary) });
const rankingPoint = z.strictObject({ w: ratio, halfLifeDays: z.number(), minFactor: ratio, recallAt5: ratio, mrr: ratio });
const promptPoint = z.strictObject({ min: ratio, margin: ratio, correctFire: ratio, falseFire: ratio });

export const pairsSchema = z.strictObject({
  file: z.literal("similarity-pairs.v1.jsonl"),
  sha256,
  devCounts: z.record(z.string(), count),
  percentiles: z.record(z.string(), percentilesSchema),
  devRange: z.record(z.string(), z.strictObject({ min: similarity, max: similarity })),
  chosen: z.strictObject({ dedup: z.number(), related: z.number() }),
  dupRecall: z.strictObject({ dev: ratio, test: ratio }),
  testFalseMerges: count,
});

export const minVectorSchema = z.strictObject({
  trueSims: percentilesSchema,
  coincidentalSims: percentilesSchema,
  histograms: z.strictObject({ edges: z.array(z.number()), true: z.array(count), coincidental: z.array(count) }),
  trueOutsideNearest: count,
  chosen: similarity,
  afterRanking: similarity,
});

export const rankingSchema = z.strictObject({
  grid: z.array(rankingPoint),
  chosen: z.strictObject({ vectorWeight: ratio, textWeight: ratio, halfLifeDays: z.number(), minFactor: ratio }),
});

export const promptSchema = z.strictObject({ grid: z.array(promptPoint), chosen: promptPoint });

export const calibrationReportSchema = z.strictObject({
  schema: z.literal("facta-calibration/v1"),
  createdAt: z.iso.datetime(),
  gitSha: z.string().nullable(),
  embedderFingerprint: z.string().min(1),
  dataset: z.strictObject({ derivedSha256: sha256, split: z.literal("v1"), devQueries: count }),
  pairs: pairsSchema,
  minVector: minVectorSchema,
  ranking: rankingSchema,
  prompt: promptSchema,
  queryInstruction: z.strictObject({ without: metricPair, with: metricPair }),
  devMetrics: z.strictObject({ starting: metrics, chosen: metrics, bm25: metrics }),
  nearThreshold: z.strictObject({
    window: z.number(),
    dedup: count,
    related: count,
    minVector: count,
    promptMin: count,
    promptMargin: count,
  }),
});

export type CalibrationReport = z.infer<typeof calibrationReportSchema>;
export type Percentiles = z.infer<typeof percentilesSchema>;
export type MetricPair = z.infer<typeof metricPair>;
export type DevMetrics = z.infer<typeof metrics>;
export type PairsSection = z.infer<typeof pairsSchema>;
export type MinVectorSection = z.infer<typeof minVectorSchema>;
export type RankingPoint = z.infer<typeof rankingPoint>;
export type PromptPoint = z.infer<typeof promptPoint>;

/** Pretty JSON with each innermost object or list on one line, so the grids stay readable. */
export function formatReport(report: object): string {
  const json = JSON.stringify(report, null, 2).replace(
    /([{[])\n\s*([^{}[\]]*?)\n\s*([}\]])/g,
    (_match, open: string, body: string, close: string) => `${open} ${body.replace(/\n\s*/g, " ")} ${close}`,
  );
  return `${json}\n`;
}
