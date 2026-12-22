import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { EvalBackend, EvalDataset, EvalMemory, EvalSearchQuery } from "../src/backend.ts";
import { createBm25Backend } from "../src/backends/bm25.ts";
import { buildEvalDataset } from "../src/longmemeval/derive.ts";
import { rawDatasetSchema } from "../src/longmemeval/raw-schema.ts";
import type { DatasetMeta } from "../src/report.ts";
import { EvalHarnessError, runEval } from "../src/run.ts";

const memories: EvalMemory[] = ["e1", "e2", "e3", "e4"].map((evalId) => ({
  evalId,
  text: `text ${evalId}`,
  scope: "global",
  createdAt: "2023-01-01T00:00:00.000Z",
}));
const base = { scopes: ["global"], now: "2023-02-01T00:00:00.000Z" };
const dataset: EvalDataset = {
  memories,
  queries: [
    { ...base, text: "one", queryId: "q1", questionType: "alpha", relevant: ["e1"] },
    { ...base, text: "two", queryId: "q2", questionType: "beta", relevant: ["e2", "e3"] },
  ],
};
const meta: DatasetMeta = {
  name: "longmemeval_s_cleaned",
  revision: "rev",
  fileSha256: "f",
  derivedSha256: "d",
  seed: 1,
  memories: 4,
  evidenceMemories: 3,
  queries: 2,
  excludedAbstention: 0,
};

interface FakeOptions {
  idMap?: (memories: readonly EvalMemory[]) => ReadonlyMap<string, string>;
  results?: Record<string, readonly string[]>;
  seen?: EvalSearchQuery[];
}

function fake(options: FakeOptions = {}): EvalBackend & { closed: number } {
  const state = { closed: 0 };
  const defaultMap = (ms: readonly EvalMemory[]) => new Map(ms.map((m) => [m.evalId, `b-${m.evalId}`] as const));
  return {
    name: "fake",
    get closed() {
      return state.closed;
    },
    async bulkLoad(ms) {
      return (options.idMap ?? defaultMap)(ms);
    },
    async search(query) {
      options.seen?.push(query);
      return (options.results ?? {})[query.text] ?? [];
    },
    async close() {
      state.closed += 1;
    },
  };
}

describe("runEval", () => {
  it("scores scripted results into the report", async () => {
    const seen: EvalSearchQuery[] = [];
    const backend = fake({ seen, results: { one: ["b-e4", "b-e1"], two: ["b-e2"] } });
    const report = await runEval(backend, dataset, meta);
    expect(report.schema).toBe("facta-eval-report/v1");
    expect(report.backend).toEqual({ name: "fake" });
    expect(report.params).toEqual({ recallK: 5, searchK: 10 });
    expect(report.dataset).toEqual(meta);
    expect(report.gitSha).toBeNull();
    expect(report.metrics.overall).toEqual({ queries: 2, recallAt5: 0.75, recallAnyAt5: 1, recallAllAt5: 0.5, mrr: 0.75 });
    expect(report.metrics.byQuestionType["alpha"]).toMatchObject({ queries: 1, recallAt5: 1, mrr: 0.5 });
    expect(report.metrics.byQuestionType["beta"]).toMatchObject({ queries: 1, recallAt5: 0.5, mrr: 1 });
    expect(report.perQuery).toBeUndefined();
    expect(backend.closed).toBe(1);
    // The backend only ever sees text, scopes and now.
    expect(seen.map((q) => Object.keys(q).sort())).toEqual([["now", "scopes", "text"], ["now", "scopes", "text"]]);
  });

  it("records the split it is given, and no split otherwise", async () => {
    const split = { version: "v1", name: "dev", queries: 2, idsSha256: "i" } as const;
    expect((await runEval(fake(), dataset, meta, { split })).split).toEqual(split);
    expect("split" in (await runEval(fake(), dataset, meta))).toBe(false);
  });

  it("adds per-query detail with evalIds on request", async () => {
    const backend = fake({ results: { one: ["b-e1"], two: [] } });
    const report = await runEval(backend, dataset, meta, { perQuery: true });
    expect(report.perQuery?.[0]).toMatchObject({ queryId: "q1", questionType: "alpha", top: ["e1"] });
    expect(report.perQuery?.[1]?.top).toEqual([]);
  });

  it("records timings and the git sha it is given", async () => {
    const report = await runEval(fake(), dataset, meta, { gitSha: "abc" });
    expect(report.gitSha).toBe("abc");
    for (const value of Object.values(report.timingMs)) expect(value).toBeGreaterThanOrEqual(0);
  });

  const bad: Array<[string, FakeOptions, RegExp]> = [
    ["a short id map", { idMap: (ms) => new Map(ms.slice(1).map((m) => [m.evalId, `b-${m.evalId}`] as const)) }, /id map/i],
    ["duplicate backend ids", { idMap: (ms) => new Map(ms.map((m) => [m.evalId, "same"] as const)) }, /unique/i],
    ["an id map with an unknown evalId", { idMap: (ms) => new Map([...ms.slice(1).map((m) => [m.evalId, `b-${m.evalId}`] as const), ["nope", "b-nope"] as const]) }, /e1/],
    ["more than k results", { results: { one: Array.from({ length: 11 }, () => "b-e1") } }, /q1/],
    ["duplicate results", { results: { one: ["b-e1", "b-e1"] } }, /duplicate/i],
    ["unknown result ids", { results: { one: ["b-zzz"] } }, /unknown/i],
  ];
  it.each(bad)("throws EvalHarnessError for %s and still closes", async (_name, options, message) => {
    const backend = fake(options);
    const error = await runEval(backend, dataset, meta).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EvalHarnessError);
    expect((error as Error).message).toMatch(message);
    expect(backend.closed).toBe(1);
  });

  it("closes the backend when a search throws", async () => {
    const backend = fake();
    backend.search = async () => {
      throw new Error("boom");
    };
    await expect(runEval(backend, dataset, meta)).rejects.toThrow("boom");
    expect(backend.closed).toBe(1);
  });
});

describe("end to end on the mini fixture", () => {
  it("finds every evidence memory with BM25", async () => {
    const raw = rawDatasetSchema.parse(JSON.parse(readFileSync(new URL("./fixtures/mini-longmemeval.json", import.meta.url), "utf8")));
    const derived = buildEvalDataset(raw, { seed: 1, targetSize: 12 });
    const report = await runEval(createBm25Backend(), derived.dataset, { ...meta, derivedSha256: derived.derivedSha256 });
    expect(report.metrics.overall).toEqual({ queries: 3, recallAt5: 1, recallAnyAt5: 1, recallAllAt5: 1, mrr: 1 });
    expect(Object.keys(report.metrics.byQuestionType)).toEqual(["knowledge-update", "multi-session", "single-session-user"]);
  });
});
