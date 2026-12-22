import { describe, expect, it } from "vitest";
import { wantsQueryMode } from "../../src/calibrate/query-instruction.ts";

const pair = (recallAt5: number, mrr: number) => ({ recallAt5, mrr });

describe("wantsQueryMode", () => {
  it("needs both metrics to improve by at least 0.01", () => {
    expect(wantsQueryMode(pair(0.6, 0.5), pair(0.61, 0.51))).toBe(true);
    expect(wantsQueryMode(pair(0.6, 0.5), pair(0.7, 0.509))).toBe(false);
    expect(wantsQueryMode(pair(0.6, 0.5), pair(0.609, 0.6))).toBe(false);
  });
});
