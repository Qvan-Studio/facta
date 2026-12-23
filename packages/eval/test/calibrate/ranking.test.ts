import { describe, expect, it } from "vitest";
import { chooseRanking, rankingGrid, type RankingPoint } from "../../src/calibrate/ranking.ts";

const point = (w: number, halfLifeDays: number, minFactor: number, objective: number): RankingPoint => ({
  w,
  halfLifeDays,
  minFactor,
  recallAt5: objective,
  mrr: objective,
});
const START = point(0.6, 30, 0.5, 0.6);
const picked = (points: RankingPoint[]) => {
  const { w, halfLifeDays, minFactor } = chooseRanking(points);
  return [w, halfLifeDays, minFactor];
};

describe("rankingGrid", () => {
  it("is every combination: 11 weights, 8 half-lives, 4 minimum factors", () => {
    const grid = rankingGrid();
    expect(grid).toHaveLength(11 * 8 * 4);
    expect(grid).toContainEqual({ w: 0.6, halfLifeDays: 30, minFactor: 0.5 });
  });
});

describe("chooseRanking", () => {
  it("keeps the starting values when they are within 0.002 of the best", () => {
    expect(picked([point(0.2, 7, 0.25, 0.6015), START])).toEqual([0.6, 30, 0.5]);
  });

  it("leaves them when the best is further away", () => {
    expect(picked([START, point(0.2, 7, 0.25, 0.603)])).toEqual([0.2, 7, 0.25]);
  });

  it("prefers fewer changed constants: a weight change counts for two", () => {
    expect(picked([point(0.5, 30, 0.5, 0.7), point(0.6, 30, 1, 0.699)])).toEqual([0.6, 30, 1]);
  });

  it("then the smallest change, in grid steps", () => {
    expect(picked([point(0.6, 730, 0.5, 0.7), point(0.6, 60, 0.5, 0.699)])).toEqual([0.6, 60, 0.5]);
  });

  it("then the higher objective", () => {
    expect(picked([point(0.6, 14, 0.5, 0.699), point(0.6, 60, 0.5, 0.7)])).toEqual([0.6, 60, 0.5]);
  });
});
