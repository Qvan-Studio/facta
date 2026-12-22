import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderMarkdown, type EvalReport } from "../src/report.ts";
import { writeReport } from "../src/report-io.ts";

const summary = (n: number, v: number) => ({ queries: n, recallAt5: v, recallAnyAt5: v, recallAllAt5: v, mrr: v });

const report: EvalReport = {
  schema: "facta-eval-report/v1",
  createdAt: "2026-12-15T00:00:00.000Z",
  gitSha: null,
  dataset: {
    name: "longmemeval_s_cleaned",
    revision: "rev",
    fileSha256: "f",
    derivedSha256: "d",
    seed: 1,
    memories: 12,
    evidenceMemories: 3,
    queries: 3,
    excludedAbstention: 1,
  },
  backend: { name: "fake" },
  params: { recallK: 5, searchK: 10 },
  metrics: { overall: summary(3, 2 / 3), byQuestionType: { alpha: summary(2, 0.5), beta: summary(1, 1) } },
  timingMs: { derive: 1, bulkLoad: 2, searchTotal: 3, searchP95: 4 },
};

describe("renderMarkdown", () => {
  it("rounds to 4 decimals and lists overall and per-type rows", () => {
    const md = renderMarkdown(report);
    expect(md).toContain("| overall | 3 | 0.6667 | 0.6667 | 0.6667 | 0.6667 |");
    expect(md).toContain("| alpha | 2 | 0.5000 | 0.5000 | 0.5000 | 0.5000 |");
    expect(md).toContain("| beta | 1 | 1.0000 | 1.0000 | 1.0000 | 1.0000 |");
    expect(md).toContain("fake");
  });
});

describe("writeReport", () => {
  it("creates the parent directory and writes 2-space JSON with a trailing newline", async () => {
    const dir = await mkdtemp(join(tmpdir(), "facta-eval-report-"));
    try {
      const path = join(dir, "nested", "out.json");
      await writeReport(report, path);
      const text = await readFile(path, "utf8");
      expect(text.endsWith("}\n")).toBe(true);
      expect(text).toContain('\n  "schema": "facta-eval-report/v1"');
      expect(JSON.parse(text)).toEqual(report);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
