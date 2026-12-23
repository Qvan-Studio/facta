import type { EvalReport } from "../../src/report.ts";

export const FINGERPRINT = "made-up-model|768|abc";

/** A made-up report: only the fields the baseline reads matter. */
export function makeReport(name: "dev" | "test", recallAt5: number, mrr: number): EvalReport {
  const summary = { queries: 200, recallAt5, recallAnyAt5: recallAt5, recallAllAt5: recallAt5, mrr };
  return {
    schema: "facta-eval-report/v1",
    createdAt: "2026-01-01T00:00:00.000Z",
    gitSha: "abc123",
    dataset: {
      name: "longmemeval_s_cleaned",
      revision: "made-up",
      fileSha256: "f".repeat(64),
      derivedSha256: "d".repeat(64),
      seed: 1,
      memories: 10,
      evidenceMemories: 2,
      queries: 400,
      excludedAbstention: 0,
    },
    backend: { name: "fake" },
    params: { recallK: 5, searchK: 10 },
    split: { version: "v1", name, queries: 200, idsSha256: (name === "dev" ? "1" : "2").repeat(64) },
    metrics: { overall: summary, byQuestionType: {} },
    timingMs: { derive: 0, bulkLoad: 0, searchTotal: 0, searchP95: 0 },
  };
}
