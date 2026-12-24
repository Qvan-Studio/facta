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
import { PAIR_LABELS, PAIRS_PATH } from "../../src/calibrate/pair-set.ts";
import { dedupThreshold } from "../../src/calibrate/pairs.ts";
import { choosePrompt } from "../../src/calibrate/prompt.ts";
import { wantsQueryMode } from "../../src/calibrate/query-instruction.ts";
import { chooseRanking, textWeightFor } from "../../src/calibrate/ranking.ts";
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

  it("chose the ranking values its grid leads to", () => {
    const { w, halfLifeDays, minFactor } = chooseRanking(report.ranking.grid);
    expect({ vectorWeight: w, textWeight: textWeightFor(w), halfLifeDays, minFactor }).toEqual(report.ranking.chosen);
  });

  it("chose the prompt values its grid leads to", () => {
    expect(choosePrompt(report.prompt.grid)).toEqual(report.prompt.chosen);
  });

  // The related threshold and the vector floor cannot be checked: their scores are not recorded.
  it("chose the dedup threshold its recorded pair ranges lead to", () => {
    // Only the highest similarity among non-duplicates counts, so each label's maximum is enough.
    const highest = PAIR_LABELS.map((label) => ({ label, similarity: report.pairs.devRange[label]!.max }));
    expect(dedupThreshold(highest)).toBe(report.pairs.chosen.dedup);
  });

  it("recorded no reason for a query instruction", () => {
    const { without, with: withIt } = report.queryInstruction;
    expect(wantsQueryMode(without, withIt)).toBe(false);
  });
});
