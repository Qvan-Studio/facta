import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EvalBackend, EvalDataset, EvalMemory, EvalQuery } from "../src/backend.ts";
import { baselineSchema } from "../src/baseline.ts";
import { runEvalCommand, type EvalCommandDeps, type EvalCommandOptions } from "../src/eval-command.ts";

// A fake backend and a made-up dataset: the gate is never exercised on the real test split here.
const memories: EvalMemory[] = [1, 2].map((n) => ({ evalId: `m${n}`, text: `memory ${n}`, scope: "global", createdAt: "2023-01-01T00:00:00.000Z" }));
const queries: EvalQuery[] = Array.from({ length: 8 }, (_, i) => ({
  queryId: `q${i}`,
  questionType: "alpha",
  text: `question ${i}`,
  scopes: ["global"],
  now: "2023-06-01T00:00:00.000Z",
  relevant: ["m1"],
}));
const dataset: EvalDataset = { memories, queries };

let dir = "";
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "facta-eval-test-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ENVIRONMENT = {
  platform: "linux",
  arch: "x64",
  cpuModel: "made-up cpu",
  cpuCount: 4,
  totalMemoryBytes: 1,
  node: "v24.0.0",
  runnerOs: null,
};

function harness(found: boolean, fingerprint: string | null = "fake|768") {
  const state = { loads: 0, closes: 0, logs: [] as string[] };
  const backend: EvalBackend = {
    name: "fake",
    ...(fingerprint === null ? {} : { fingerprint }),
    bulkLoad: async (items) => (state.loads++, new Map(items.map((m) => [m.evalId, m.evalId]))),
    search: async () => (found ? ["m1"] : ["m2"]),
    close: async () => void state.closes++,
  };
  const deps: EvalCommandDeps = {
    createBackend: async () => backend,
    dataset,
    meta: {
      name: "longmemeval_s_cleaned",
      revision: "made-up",
      fileSha256: "f",
      derivedSha256: "d".repeat(64),
      seed: 1,
      memories: 2,
      evidenceMemories: 1,
      queries: 8,
      excludedAbstention: 0,
    },
    gitSha: "abc",
    environment: ENVIRONMENT,
    deriveMs: 0,
    log: (line) => void state.logs.push(line),
  };
  return { deps, state };
}

const options = (over: Partial<EvalCommandOptions>): EvalCommandOptions => ({
  split: "test",
  outPath: join(dir, "out", "eval-fake.json"),
  perQuery: false,
  ...over,
});
const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as { split?: { name: string } };

describe("--write-baseline", () => {
  it("loads once, runs test and dev, and writes the baseline and both reports", async () => {
    const { deps, state } = harness(true);
    const writeBaseline = join(dir, "baseline.json");
    expect(await runEvalCommand(options({ writeBaseline }), deps)).toBe(0);
    expect(state).toMatchObject({ loads: 1, closes: 1 });
    const baseline = baselineSchema.parse(JSON.parse(readFileSync(writeBaseline, "utf8")));
    expect(baseline.metrics.test.recallAt5).toBe(1);
    expect(baseline.split).toMatchObject({ devQueries: 4, testQueries: 4 });
    expect(read(join(dir, "out", "eval-fake.json")).split?.name).toBe("test");
    expect(read(join(dir, "out", "eval-fake-dev.json")).split?.name).toBe("dev");
  });

  it("records every test question's score without --per-query", async () => {
    const { deps } = harness(true);
    const writeBaseline = join(dir, "baseline.json");
    await runEvalCommand(options({ writeBaseline, perQuery: false }), deps);
    const { testQuestions } = baselineSchema.parse(JSON.parse(readFileSync(writeBaseline, "utf8")));
    expect(Object.values(testQuestions!)).toEqual([1, 1, 1, 1]);
  });
});

describe("--check-baseline", () => {
  async function recorded(): Promise<string> {
    const path = join(dir, "baseline.json");
    await runEvalCommand(options({ writeBaseline: path }), harness(true).deps);
    return path;
  }

  it("exits 0 when the metrics hold and prints the table", async () => {
    const checkBaseline = await recorded();
    const { deps, state } = harness(true);
    expect(await runEvalCommand(options({ checkBaseline }), deps)).toBe(0);
    expect(state.logs.join("\n")).toContain("| recallAt5 |");
  });

  it("exits 1 on a regression, after writing the report and the summary", async () => {
    const checkBaseline = await recorded();
    const summaryFile = join(dir, "summary.md");
    const outPath = join(dir, "regressed.json");
    expect(await runEvalCommand(options({ checkBaseline, outPath, summaryFile }), harness(false).deps)).toBe(1);
    expect(read(outPath).split?.name).toBe("test");
    const summary = readFileSync(summaryFile, "utf8");
    expect(summary).toContain("| recallAt5 |");
    expect(summary).toContain("4 lost, 0 gained");
    expect(summary).toMatch(/\| q\d \| 1\.0000 \| 0\.0000 \| lost \|/);
  });

  it("writes the report before failing on a file that is not a baseline", async () => {
    const checkBaseline = join(dir, "bad.json");
    writeFileSync(checkBaseline, "{}");
    const outPath = join(dir, "kept.json");
    await expect(runEvalCommand(options({ checkBaseline, outPath }), harness(true).deps)).rejects.toThrow();
    expect(read(outPath).split?.name).toBe("test");
  });

  it("without a baseline file, fails saying so and leaves this run's baseline next to the report", async () => {
    const checkBaseline = join(dir, "baseline.json");
    const outPath = join(dir, "eval-fake.json");
    const summaryFile = join(dir, "summary.md");
    const { deps, state } = harness(true);
    expect(await runEvalCommand(options({ checkBaseline, outPath, summaryFile }), deps)).toBe(1);
    expect(state).toMatchObject({ loads: 1, closes: 1 });
    expect(read(outPath).split?.name).toBe("test");
    const candidate = join(dir, "eval-fake-baseline.json");
    expect(baselineSchema.parse(JSON.parse(readFileSync(candidate, "utf8"))).metrics.dev.queries).toBe(4);
    for (const text of [state.logs.join("\n"), readFileSync(summaryFile, "utf8")]) {
      expect(text).toContain(`No baseline at ${checkBaseline}`);
      expect(text).toContain("eval-fake-baseline.json");
    }
  });

  it("records the machine it ran on in the report", async () => {
    const outPath = join(dir, "env.json");
    await runEvalCommand(options({ outPath }), harness(true).deps);
    expect((JSON.parse(readFileSync(outPath, "utf8")) as { environment?: unknown }).environment).toEqual(ENVIRONMENT);
  });

  it("refuses a split other than test before loading anything", async () => {
    const { deps, state } = harness(true);
    await expect(runEvalCommand(options({ split: "dev", checkBaseline: "x" }), deps)).rejects.toThrow(/--split test/);
    await expect(runEvalCommand(options({ split: "all", writeBaseline: "x" }), deps)).rejects.toThrow(/--split test/);
    expect(state.loads).toBe(0);
  });

  it("refuses a backend without an embedder fingerprint", async () => {
    const checkBaseline = await recorded();
    await expect(runEvalCommand(options({ checkBaseline }), harness(true, null).deps)).rejects.toThrow(/fingerprint/);
  });
});
