import { describe, expect, it } from "vitest";
import { choosePrompt, promptGrid, promptRates, type PromptPoint } from "../../src/calibrate/prompt.ts";

const match = (id: string, similarity: number) => ({ id, similarity });
const point = (min: number, margin: number, correctFire: number, falseFire: number): PromptPoint => ({ min, margin, correctFire, falseFire });

describe("promptRates", () => {
  const hit = { relevant: new Set(["r"]), matches: [match("r", 0.9), match("x", 0.6), match("y", 0.5)] };
  const wrong = { relevant: new Set(["r"]), matches: [match("x", 0.85), match("r", 0.6), match("y", 0.5)] };

  it("counts a fire as correct only when it contains a relevant memory", () => {
    expect(promptRates([hit, wrong], 0.8, 0.05).correctFire).toBe(0.5);
  });

  it("counts any fire without the relevant memories as false", () => {
    expect(promptRates([hit, wrong], 0.8, 0.05).falseFire).toBe(0.5);
    expect(promptRates([hit, wrong], 0.55, 0.05).falseFire).toBe(1);
    expect(promptRates([hit, wrong], 0.95, 0.05)).toEqual({ correctFire: 0, falseFire: 0 });
  });

  // The cut to PROMPT_MAX_RESULTS + 1 cannot be observed here: selectPromptRecall never looks further.
  // What can fail is removing the relevant memories before it: the next match then stands alone.
  it("lets the next match stand in once the relevant one is removed", () => {
    const matches = [match("r", 0.99), match("a", 0.9), match("b", 0.5)];
    expect(promptRates([{ relevant: new Set(["r"]), matches }], 0.8, 0.05)).toEqual({ correctFire: 1, falseFire: 1 });
  });
});

describe("promptGrid", () => {
  it("is min 0.50..0.95 by 0.01 times margin 0..0.100 by 0.005", () => {
    const grid = promptGrid([]);
    expect(grid).toHaveLength(46 * 21);
    expect(grid[0]).toMatchObject({ min: 0.5, margin: 0 });
    expect(grid.at(-1)).toMatchObject({ min: 0.95, margin: 0.1 });
  });
});

describe("choosePrompt", () => {
  it("maximizes correct fires under the 0.05 false-fire cap, cap included", () => {
    expect(choosePrompt([point(0.6, 0, 0.9, 0.0501), point(0.7, 0, 0.5, 0.05), point(0.8, 0, 0.4, 0)])).toEqual(point(0.7, 0, 0.5, 0.05));
  });

  it("breaks ties by the higher minimum, then the higher margin", () => {
    const tied = [point(0.7, 0.05, 0.5, 0), point(0.8, 0.01, 0.5, 0), point(0.8, 0.02, 0.5, 0)];
    expect(choosePrompt(tied)).toEqual(point(0.8, 0.02, 0.5, 0));
  });

  it("takes the lowest false-fire rate when none reaches the cap", () => {
    expect(choosePrompt([point(0.6, 0, 0.9, 0.3), point(0.9, 0, 0.1, 0.1)])).toEqual(point(0.9, 0, 0.1, 0.1));
  });
});
