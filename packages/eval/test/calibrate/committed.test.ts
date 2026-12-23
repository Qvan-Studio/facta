import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  DEDUP_SIMILARITY,
  DEFAULT_RECENCY,
  DEFAULT_RRF_WEIGHTS,
  MIN_VECTOR_SIMILARITY,
  PROMPT_MARGIN,
  PROMPT_MIN_SIMILARITY,
  RELATED_SIMILARITY,
} from "@qvan-studio/facta/eval";
import { describe, expect, it } from "vitest";
import { COMMITTED_PATH } from "../../src/calibrate/args.ts";
import { PAIRS_PATH } from "../../src/calibrate/pair-set.ts";
import { calibrationReportSchema } from "../../src/calibrate/report.ts";

const text = readFileSync(COMMITTED_PATH, "utf8");
const report = calibrationReportSchema.parse(JSON.parse(text));

describe("the committed calibration file", () => {
  it("was made from the committed pair set", () => {
    expect(report.pairs.sha256).toBe(createHash("sha256").update(readFileSync(PAIRS_PATH)).digest("hex"));
  });

  it("holds no local path", () => {
    expect(text).not.toMatch(/\/Users\/|\/home\/|\/private\/|[A-Z]:\\/);
  });

  it("is where the core's constants come from", () => {
    expect({
      dedup: DEDUP_SIMILARITY,
      related: RELATED_SIMILARITY,
      minVector: MIN_VECTOR_SIMILARITY,
      promptMin: PROMPT_MIN_SIMILARITY,
      promptMargin: PROMPT_MARGIN,
      vectorWeight: DEFAULT_RRF_WEIGHTS.vector,
      textWeight: DEFAULT_RRF_WEIGHTS.text,
      halfLifeDays: DEFAULT_RECENCY.halfLifeDays,
      minFactor: DEFAULT_RECENCY.minFactor,
    }).toEqual({
      dedup: report.pairs.chosen.dedup,
      related: report.pairs.chosen.related,
      minVector: report.minVector.afterRanking,
      promptMin: report.prompt.chosen.min,
      promptMargin: report.prompt.chosen.margin,
      ...report.ranking.chosen,
    });
  });
});
