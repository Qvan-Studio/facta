import { describe, expect, it } from "vitest";
import type { EvalDataset } from "../../src/backend.ts";
import type { Pair } from "../../src/calibrate/pair-set.ts";
import { calibrationReportSchema } from "../../src/calibrate/report.ts";
import { runCalibration, type CalibrationInput, type CalibrationStep } from "../../src/calibrate/run.ts";
import { splitQueries } from "../../src/split.ts";
import { openHashingStack } from "../support/hashing-stack.ts";

// Made-up data and hashing vectors: this holds the wiring, not any chosen value.
const NOUNS = ["otter", "kite", "lantern", "pebble", "paddle", "compass", "barrel", "anchor", "ladder", "kettle", "saddle", "violin"];
const memories = NOUNS.map((noun, i) => ({
  evalId: `s${i}#0`,
  text: `The ${noun} is stored in room number ${i}`,
  scope: "global",
  createdAt: `2023-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`,
}));
const queries = NOUNS.slice(0, 8).map((noun, i) => ({
  queryId: `q${i}`,
  questionType: i % 2 === 0 ? "alpha" : "beta",
  text: `which room is the ${noun} in`,
  scopes: ["global"],
  now: "2023-06-01T00:00:00.000Z",
  relevant: [`s${i}#0`],
}));
const dataset: EvalDataset = { memories, queries };
const pairs: Pair[] = (["duplicate", "conflict", "related", "unrelated"] as const).flatMap((label, l) =>
  [0, 1, 2, 3].map((i) => ({
    id: `p${l}${i}00`,
    a: `${NOUNS[i]} alpha ${label}`,
    b: label === "unrelated" ? `${NOUNS[i + 4]} omega` : `${NOUNS[i]} alpha ${label} ${"x".repeat(l)}`,
    label,
  })),
);

function input(seen: { opens: number; embedded: string[]; loads: number }): CalibrationInput {
  return {
    openStack: async (dbPath) => {
      seen.opens += 1;
      const stack = await openHashingStack(dbPath);
      return {
        ...stack,
        embed: (texts) => (seen.embedded.push(...texts), stack.embed(texts)),
        bulkRemember: (items) => ((seen.loads += 1), stack.bulkRemember(items)),
      };
    },
    dataset,
    meta: {
      name: "longmemeval_s_cleaned",
      revision: "made-up",
      fileSha256: "f".repeat(64),
      derivedSha256: "d".repeat(64),
      seed: 1,
      memories: memories.length,
      evidenceMemories: 8,
      queries: queries.length,
      excludedAbstention: 0,
    },
    pairs,
    pairsSha256: "a".repeat(64),
    gitSha: "abc",
  };
}
const run = async (step: CalibrationStep) => {
  const seen = { opens: 0, embedded: [] as string[], loads: 0 };
  return { report: await runCalibration(step, input(seen)), seen };
};

describe("runCalibration", () => {
  it("runs every step on one load and returns a full report, dev queries only", async () => {
    const { report, seen } = await run("all");
    expect(() => calibrationReportSchema.parse(report)).not.toThrow();
    expect(seen).toMatchObject({ opens: 1, loads: 1 });
    const { dev, test } = splitQueries(queries);
    for (const query of dev) expect(seen.embedded).toContain(query.text);
    for (const query of test) expect(seen.embedded.join("\n")).not.toContain(query.text);
    expect(report.dataset!.devQueries).toBe(dev.length);
    expect(report.devMetrics!.bm25.overall.queries).toBe(dev.length);
  });

  it("gives the same report twice, apart from the time", async () => {
    const [first, second] = [await run("all"), await run("all")];
    expect({ ...second.report, createdAt: "" }).toEqual({ ...first.report, createdAt: "" });
  });

  it("runs the pair step without loading the memories", async () => {
    const { report, seen } = await run("pairs");
    expect(report.pairs!.devCounts).toEqual({ duplicate: 2, conflict: 2, related: 2, unrelated: 2 });
    expect(report.minVector).toBeUndefined();
    expect(seen).toMatchObject({ opens: 1, loads: 0 });
  });

  it.each([
    ["min-vector", ["minVector"]],
    ["ranking", ["minVector", "ranking"]],
    ["prompt", ["prompt"]],
    ["query-instruction", ["minVector", "ranking", "queryInstruction"]],
  ] as const)("step %s records what it needed and nothing else", async (step, sections) => {
    const { report } = await run(step);
    const all = ["pairs", "minVector", "ranking", "prompt", "queryInstruction", "devMetrics"];
    expect(all.filter((key) => key in report)).toEqual(sections);
  });
});
