import { describe, expect, it } from "vitest";
import { QUERY_EMBED_P95_BUDGET_MS, SEARCH_RANK_P95_BUDGET_MS } from "../../src/bench/budgets.ts";
import { buildReport, evaluateBudgets, renderMarkdown, type BenchReport } from "../../src/bench/report.ts";

function report(searchP95: number, embedP95: number): BenchReport {
  const stats = { samples: 100, p50Ms: 1, p99Ms: 2, maxMs: 3 };
  return {
    schema: "facta-bench-report/v1",
    createdAt: "2026-01-01T00:00:00.000Z",
    gitSha: null,
    environment: { platform: "linux", arch: "x64", cpuModel: "cpu", cpuCount: 2, totalMemoryBytes: 1, node: "v24", runnerOs: null },
    corpus: { size: 10, seed: 1, dims: 4, searchQueries: 200, embedTexts: 100, sha256: "ab" },
    search: { ...stats, p95Ms: searchP95, attempts: [], backend: "brute-force-cosine", k: 10, warmup: 20, loadMs: 1, budgetP95Ms: SEARCH_RANK_P95_BUDGET_MS, withinBudget: searchP95 < SEARCH_RANK_P95_BUDGET_MS },
    embed: { ...stats, p95Ms: embedP95, attempts: [], embedder: "hashing-bow-768", warmup: 5, budgetP95Ms: QUERY_EMBED_P95_BUDGET_MS, withinBudget: embedP95 < QUERY_EMBED_P95_BUDGET_MS },
  };
}

describe("evaluateBudgets", () => {
  it("passes at 49.9 ms and fails at exactly 50 ms (strict <)", () => {
    expect(evaluateBudgets(report(49.9, 10)).ok).toBe(true);
    const over = evaluateBudgets(report(50, 10));
    expect(over.ok).toBe(false);
    expect(over.failures).toHaveLength(1);
    expect(over.failures[0]).toContain("search");
  });

  it("names every path over budget", () => {
    const over = evaluateBudgets(report(60, 150));
    expect(over.failures).toHaveLength(2);
    expect(over.failures[1]).toContain("embed");
  });

  it("does not trust the stored withinBudget flag", () => {
    const r = report(60, 10);
    expect(evaluateBudgets({ ...r, search: { ...r.search, withinBudget: true } }).ok).toBe(false);
  });
});

describe("renderMarkdown", () => {
  it("has one row per path", () => {
    const md = renderMarkdown(report(12.345, 99));
    expect(md).toContain("search+rank");
    expect(md).toContain("query embed");
    expect(md).toContain("12.35");
  });
});

describe("buildReport", () => {
  it("applies the strict budget comparison and carries the corpus hash", () => {
    const base = report(1, 1);
    const built = buildReport({
      createdAt: base.createdAt,
      gitSha: null,
      environment: base.environment,
      options: { size: 10, seed: 1, dims: 4, now: "2026-01-01T00:00:00.000Z" },
      corpus: { memories: [], searchQueries: [], embedTexts: [], sha256: "ab" },
      search: { ...base.search, p95Ms: 50 },
      embed: { ...base.embed, p95Ms: 149.9 },
    });
    expect(built.search.withinBudget).toBe(false);
    expect(built.embed.withinBudget).toBe(true);
    expect(built.corpus.sha256).toBe("ab");
    expect(built.schema).toBe("facta-bench-report/v1");
  });
});
