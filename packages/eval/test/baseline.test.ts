import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { baselineSchema, compareToBaseline, movedQuestions, renderComparison, toBaseline } from "../src/baseline.ts";
import type { EvalReport } from "../src/report.ts";
import { FINGERPRINT, idsSha256, makeReport, queryIds } from "./support/reports.ts";

const COMMITTED = fileURLToPath(new URL("../baseline.json", import.meta.url));
const baseline = toBaseline(makeReport("test", 0.6, 0.5), makeReport("dev", 0.7, 0.55), FINGERPRINT);
const TOLERANCE = 1 / 200;
const check = (recallAt5: number, mrr: number) => compareToBaseline(makeReport("test", recallAt5, mrr), baseline, FINGERPRINT);

describe("toBaseline", () => {
  it("records both splits, and one test query as the tolerance", () => {
    expect(baselineSchema.parse(baseline)).toEqual(baseline);
    expect(baseline.tolerance).toEqual({ recallAt5: TOLERANCE, mrr: TOLERANCE });
    expect(baseline.metrics).toEqual({ test: { queries: 200, recallAt5: 0.6, mrr: 0.5 }, dev: { queries: 200, recallAt5: 0.7, mrr: 0.55 } });
    expect(baseline.split).toEqual({ version: "v1", devQueries: 200, testQueries: 200, testIdsSha256: idsSha256("test") });
    expect(baseline.embedderFingerprint).toBe(FINGERPRINT);
    expect(baseline.backend).toBe("fake");
  });

  it("records the recall@5 of every test question, sorted by id", () => {
    const report = makeReport("test", 0.6, 0.5);
    const reversed = { ...report, perQuery: [...report.perQuery!].reverse() };
    const recorded = toBaseline(reversed, makeReport("dev", 0.7, 0.55), FINGERPRINT).testQuestions!;
    expect(Object.keys(recorded)).toEqual(queryIds("test"));
    expect(new Set(Object.values(recorded))).toEqual(new Set([0.6]));
  });

  it("refuses a test report without per-question scores", () => {
    const { perQuery: _, ...bare } = makeReport("test", 0.6, 0.5);
    expect(() => toBaseline(bare, makeReport("dev", 0.7, 0.55), FINGERPRINT)).toThrow(/per-question/);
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
    [
      "backend",
      () => compareToBaseline({ ...makeReport("test", 0.6, 0.5), backend: { name: "other" } }, baseline, FINGERPRINT),
    ],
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

/** A report of the test split in which the questions at these indexes score these values. */
function withScores(scores: Readonly<Record<number, number>>): EvalReport {
  const report = makeReport("test", 0.6, 0.5);
  const perQuery = report.perQuery!.map((row, i) =>
    scores[i] === undefined ? row : { ...row, scores: { ...row.scores, recallAt5: scores[i] } },
  );
  return { ...report, perQuery };
}

describe("questions that moved", () => {
  const [first, second] = queryIds("test") as [string, string];
  const before = toBaseline(withScores({ 0: 1, 1: 0 }), makeReport("dev", 0.7, 0.55), FINGERPRINT);
  const swapped = withScores({ 0: 0, 1: 1 });

  it("lists them even when the averages are equal, and never fails on them", () => {
    const result = compareToBaseline(swapped, before, FINGERPRINT);
    expect(result).toMatchObject({ ok: true, failures: [] });
    expect(result.moved).toEqual({
      lost: [{ queryId: first, before: 1, now: 0 }],
      gained: [{ queryId: second, before: 0, now: 1 }],
    });
    const text = renderComparison(result);
    expect(text).toContain("Questions that moved (recall@5): 1 lost, 1 gained. This never fails the check");
    expect(text).toContain(`| question | baseline | now | |\n|---|---|---|---|\n| ${first} | 1.0000 | 0.0000 | lost |`);
    expect(text).toContain(`| ${second} | 0.0000 | 1.0000 | gained |`);
  });

  it("sorts each list by id, whatever the order of the report", () => {
    const report = withScores({ 0: 0, 2: 0, 3: 0 });
    const reversed = { ...report, perQuery: [...report.perQuery!].reverse() };
    const lost = movedQuestions(reversed, before)!.lost.map((q) => q.queryId);
    expect(lost).toEqual([0, 2, 3].map((i) => queryIds("test")[i]));
  });

  it("is empty when nothing moved, float noise included", () => {
    const result = compareToBaseline(withScores({ 0: 1, 1: 0, 2: 0.6 + 1e-15, 3: 0.6 - 1e-15 }), before, FINGERPRINT);
    expect(result.moved).toEqual({ lost: [], gained: [] });
    expect(renderComparison(result)).toContain("Questions that moved (recall@5): none.");
  });

  it("is null for a baseline without per-question scores, which still parses", () => {
    const { testQuestions: _, ...old } = before;
    const result = compareToBaseline(swapped, baselineSchema.parse(old), FINGERPRINT);
    expect(result).toMatchObject({ ok: true, moved: null });
    expect(renderComparison(result)).toContain("not compared (the baseline has no per-question scores");
  });

  it("is null for a report without per-question scores", () => {
    const { perQuery: _, ...bare } = swapped;
    expect(movedQuestions(bare, before)).toBeNull();
  });

  it("is null when the set of test questions differs", () => {
    const report = makeReport("test", 0.6, 0.5);
    const [head, ...rest] = report.perQuery!;
    const renamed = { ...report, perQuery: [{ ...head!, queryId: "q-made-up-new" }, ...rest] };
    expect(movedQuestions(renamed, before)).toBeNull();
    expect(movedQuestions({ ...report, perQuery: rest }, before)).toBeNull();
  });
});

describe("baselineSchema", () => {
  const scores = baseline.testQuestions ?? {};
  const [first, ...others] = queryIds("test") as [string, ...string[]];
  const kept = Object.fromEntries(others.map((id) => [id, scores[id]!]));

  it.each([
    ["a missing", kept],
    ["a changed", { ...kept, "q-made-up-other": 0.6 }],
  ])("rejects %s question id", (_what, testQuestions) => {
    expect(scores[first]).toBe(0.6);
    expect(() => baselineSchema.parse({ ...baseline, testQuestions })).toThrow(/testQuestions/);
  });

  it.each(["recallAt5", "mrr"])("rejects a %s tolerance above one test question", (metric) => {
    const tolerance = { ...baseline.tolerance, [metric]: 2 / 200 };
    expect(() => baselineSchema.parse({ ...baseline, tolerance })).toThrow(/one test question/);
  });

  it("accepts a stricter tolerance", () => {
    expect(() => baselineSchema.parse({ ...baseline, tolerance: { recallAt5: 0, mrr: 0 } })).not.toThrow();
  });
});

describe("the committed baseline.json", () => {
  const committed = () => baselineSchema.parse(JSON.parse(readFileSync(COMMITTED, "utf8")));

  it("parses", () => {
    expect(committed).not.toThrow();
  });

  it("holds the recall@5 of every test question", () => {
    expect(committed().testQuestions).toBeDefined();
  });
});
