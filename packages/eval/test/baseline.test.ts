import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { baselineSchema, compareToBaseline, renderComparison, toBaseline } from "../src/baseline.ts";
import { FINGERPRINT, makeReport } from "./support/reports.ts";

const COMMITTED = fileURLToPath(new URL("../baseline.json", import.meta.url));
const baseline = toBaseline(makeReport("test", 0.6, 0.5), makeReport("dev", 0.7, 0.55), FINGERPRINT);
const TOLERANCE = 1 / 200;
const check = (recallAt5: number, mrr: number) => compareToBaseline(makeReport("test", recallAt5, mrr), baseline, FINGERPRINT);

describe("toBaseline", () => {
  it("records both splits, and one test query as the tolerance", () => {
    expect(baselineSchema.parse(baseline)).toEqual(baseline);
    expect(baseline.tolerance).toEqual({ recallAt5: TOLERANCE, mrr: TOLERANCE });
    expect(baseline.metrics).toEqual({ test: { queries: 200, recallAt5: 0.6, mrr: 0.5 }, dev: { queries: 200, recallAt5: 0.7, mrr: 0.55 } });
    expect(baseline.split).toEqual({ version: "v1", devQueries: 200, testQueries: 200, testIdsSha256: "2".repeat(64) });
    expect(baseline.embedderFingerprint).toBe(FINGERPRINT);
    expect(baseline.backend).toBe("fake");
  });

  it("refuses swapped splits and reports of different datasets", () => {
    const test = makeReport("test", 0.6, 0.5);
    const dev = makeReport("dev", 0.7, 0.55);
    expect(() => toBaseline(dev, test, FINGERPRINT)).toThrow(/split/);
    const other = { ...dev, dataset: { ...dev.dataset, derivedSha256: "e".repeat(64) } };
    expect(() => toBaseline(test, other, FINGERPRINT)).toThrow(/same dataset/);
  });
});

describe("compareToBaseline", () => {
  it("passes when nothing moved", () => {
    const result = check(0.6, 0.5);
    expect(result).toMatchObject({ ok: true, failures: [] });
    expect(result.rows.map((r) => [r.metric, r.delta, r.tolerance])).toEqual([
      ["recallAt5", 0, TOLERANCE],
      ["mrr", 0, TOLERANCE],
    ]);
  });

  it("passes a drop of exactly the tolerance", () => {
    expect(check(0.6 - TOLERANCE, 0.5 - TOLERANCE).ok).toBe(true);
  });

  it.each([
    ["recallAt5", 0.6 - TOLERANCE - 0.0001, 0.5],
    ["mrr", 0.6, 0.5 - TOLERANCE - 0.0001],
  ])("fails a drop of more than the tolerance, naming %s", (metric, recallAt5, mrr) => {
    const result = check(recallAt5, mrr);
    expect(result.ok).toBe(false);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toContain(metric);
  });

  it.each([
    ["embedder", () => compareToBaseline(makeReport("test", 0.6, 0.5), baseline, "another|model")],
    [
      "dataset",
      () => {
        const report = makeReport("test", 0.6, 0.5);
        return compareToBaseline({ ...report, dataset: { ...report.dataset, derivedSha256: "e".repeat(64) } }, baseline, FINGERPRINT);
      },
    ],
    [
      "split version",
      () => {
        const report = makeReport("test", 0.6, 0.5);
        return compareToBaseline({ ...report, split: { ...report.split!, version: "v2" } }, baseline, FINGERPRINT);
      },
    ],
    [
      "set of test questions",
      () => {
        const report = makeReport("test", 0.6, 0.5);
        return compareToBaseline({ ...report, split: { ...report.split!, idsSha256: "9".repeat(64) } }, baseline, FINGERPRINT);
      },
    ],
  ])("fails on a different %s with the re-record message", (_what, run) => {
    const result = run();
    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toContain("re-record it as packages/eval/README.md describes");
  });

  it("does not judge the machine the report came from", () => {
    const environment = { platform: "other", arch: "arm64", cpuModel: "x", cpuCount: 1, totalMemoryBytes: 1, node: "v0", runnerOs: null };
    expect(compareToBaseline({ ...makeReport("test", 0.6, 0.5), environment }, baseline, FINGERPRINT).ok).toBe(true);
  });

  it("fails a report that is not the test split", () => {
    const result = compareToBaseline(makeReport("dev", 0.6, 0.5), baseline, FINGERPRINT);
    expect(result.ok).toBe(false);
    expect(result.failures.join("\n")).toContain("test split");
  });

  it("passes an improvement and suggests re-recording", () => {
    const result = check(0.6 + 2 * TOLERANCE, 0.5);
    expect(result.ok).toBe(true);
    expect(renderComparison(result)).toContain("consider re-recording the baseline");
    expect(renderComparison(check(0.6, 0.5))).not.toContain("consider re-recording");
  });

  it("prints a row per metric with baseline, current, delta and tolerance", () => {
    expect(renderComparison(check(0.59, 0.5))).toContain("| recallAt5 | 0.6000 | 0.5900 | -0.0100 | 0.0050 |");
  });
});

// Skipped until the file exists: the baseline is recorded from the test split after review (#19).
describe.skipIf(!existsSync(COMMITTED))("the committed baseline.json (skipped while packages/eval/baseline.json is not recorded)", () => {
  it("parses", () => {
    expect(() => baselineSchema.parse(JSON.parse(readFileSync(COMMITTED, "utf8")))).not.toThrow();
  });
});
