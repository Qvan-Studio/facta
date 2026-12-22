import { describe, expect, it } from "vitest";
import { BENCH_NOW, EMBED_WARMUP, SEARCH_ROUNDS, SEARCH_WARMUP } from "../../src/bench/budgets.ts";
import { generateCorpus } from "../../src/bench/corpus.ts";
import { buildReport, evaluateBudgets, renderMarkdown, type BenchReport } from "../../src/bench/report.ts";
import { runBenches } from "../../src/bench/run-bench.ts";
import type { BenchBackend, BenchEmbedder } from "../../src/bench/types.ts";

const corpus = generateCorpus({ size: 30, seed: 3, dims: 4, now: BENCH_NOW });
const SEARCH_ATTEMPT = SEARCH_ROUNDS * corpus.searchQueries.length;
const EMBED_ATTEMPT = corpus.embedTexts.length;
const SLOW = 500;

/** Timed calls of attempt n (0-based, after the warmup) are slow while n < slowAttempts. */
async function run(retries: number, slow: { search: number; embed: number }) {
  let t = 0;
  const clock = { now: () => t };
  const calls = { search: 0, embed: 0 };
  const duration = (call: number, warmup: number, size: number, slowAttempts: number) =>
    call >= warmup && Math.floor((call - warmup) / size) < slowAttempts ? SLOW : 1;
  const backend: BenchBackend = {
    name: "fake",
    load: async () => {},
    searchAndRank: async () => {
      t += duration(calls.search++, SEARCH_WARMUP, SEARCH_ATTEMPT, slow.search);
      return [corpus.memories[0]!.id];
    },
    close: async () => {},
  };
  const embedder: BenchEmbedder = {
    name: "fake-embedder",
    dims: 4,
    embed: async () => {
      t += duration(calls.embed++, EMBED_WARMUP, EMBED_ATTEMPT, slow.embed);
      return [new Float32Array(4)];
    },
    close: async () => {},
  };
  const result = await runBenches(async () => backend, async () => embedder, corpus, clock, retries);
  return { ...result, calls };
}

function report(result: Awaited<ReturnType<typeof run>>): BenchReport {
  const environment = { platform: "linux", arch: "x64", cpuModel: "cpu", cpuCount: 2, totalMemoryBytes: 1, node: "v24", runnerOs: null };
  const options = { size: 30, seed: 3, dims: 4, now: BENCH_NOW };
  return buildReport({ createdAt: BENCH_NOW, gitSha: null, environment, options, corpus, search: result.search, embed: result.embed });
}

describe("--retries", () => {
  it("re-measures an over-budget path once and judges on the last run", async () => {
    const result = await run(1, { search: 1, embed: 1 });
    expect(result.search.attempts.map((a) => a.p95Ms)).toEqual([SLOW, 1]);
    expect(result.embed.attempts.map((a) => a.p95Ms)).toEqual([SLOW, 1]);
    expect(evaluateBudgets(report(result)).ok).toBe(true);
    expect(report(result).search.attempts).toHaveLength(2);
    expect(renderMarkdown(report(result))).toContain("re-measured");
  });

  it("fails without a retry, with its single attempt recorded", async () => {
    const result = await run(0, { search: 1, embed: 1 });
    expect(result.search.attempts).toHaveLength(1);
    expect(evaluateBudgets(report(result)).failures).toHaveLength(2);
  });

  it("fails a real regression on both runs, and stops at the limit", async () => {
    const result = await run(1, { search: 5, embed: 5 });
    expect(result.search.attempts).toHaveLength(2);
    expect(result.calls.search).toBe(SEARCH_WARMUP + 2 * SEARCH_ATTEMPT);
    expect(evaluateBudgets(report(result)).ok).toBe(false);
  });

  it("does not repeat a path that is within budget", async () => {
    const result = await run(2, { search: 0, embed: 1 });
    expect(result.search.attempts).toHaveLength(1);
    expect(result.embed.attempts).toHaveLength(2);
    expect(result.calls.search).toBe(SEARCH_WARMUP + SEARCH_ATTEMPT);
  });
});
