import { describe, expect, it } from "vitest";
import { scoreQuery, summarize, summarizeByType } from "../src/metrics.ts";

describe("scoreQuery", () => {
  it("scores a query with both relevant ids in the top 5", () => {
    expect(scoreQuery(["a", "b"], ["x", "a", "y", "b", "z"])).toEqual({
      recallAt5: 1,
      recallAnyAt5: 1,
      recallAllAt5: 1,
      mrr: 0.5,
    });
  });

  it("scores zero for an empty result", () => {
    expect(scoreQuery(["a"], [])).toEqual({ recallAt5: 0, recallAnyAt5: 0, recallAllAt5: 0, mrr: 0 });
  });

  it("gives no recall but a reciprocal rank for a hit at rank 7", () => {
    const top = ["x1", "x2", "x3", "x4", "x5", "x6", "a"];
    expect(scoreQuery(["a"], top)).toEqual({ recallAt5: 0, recallAnyAt5: 0, recallAllAt5: 0, mrr: 1 / 7 });
  });

  it("gives partial recall when only some relevant ids are in the top 5", () => {
    expect(scoreQuery(["a", "b"], ["a", "x"])).toEqual({
      recallAt5: 0.5,
      recallAnyAt5: 1,
      recallAllAt5: 0,
      mrr: 1,
    });
  });

  it("ignores ranks past 10 for mrr", () => {
    const top = Array.from({ length: 10 }, (_, i) => `x${i}`).concat("a");
    expect(scoreQuery(["a"], top).mrr).toBe(0);
  });
});

describe("summarize", () => {
  it("takes plain means and counts queries", () => {
    const one = { recallAt5: 1, recallAnyAt5: 1, recallAllAt5: 1, mrr: 1 };
    const zero = { recallAt5: 0, recallAnyAt5: 0, recallAllAt5: 0, mrr: 0 };
    expect(summarize([one, zero])).toEqual({
      queries: 2,
      recallAt5: 0.5,
      recallAnyAt5: 0.5,
      recallAllAt5: 0.5,
      mrr: 0.5,
    });
  });

  it("returns zeros for no queries", () => {
    expect(summarize([]).queries).toBe(0);
  });
});

describe("summarizeByType", () => {
  it("groups by question type", () => {
    const one = { recallAt5: 1, recallAnyAt5: 1, recallAllAt5: 1, mrr: 1 };
    const zero = { recallAt5: 0, recallAnyAt5: 0, recallAllAt5: 0, mrr: 0 };
    const out = summarizeByType([
      { questionType: "b", scores: one },
      { questionType: "a", scores: zero },
      { questionType: "b", scores: zero },
    ]);
    expect(Object.keys(out)).toEqual(["a", "b"]);
    expect(out["a"]?.queries).toBe(1);
    expect(out["b"]).toMatchObject({ queries: 2, recallAt5: 0.5, mrr: 0.5 });
  });
});
