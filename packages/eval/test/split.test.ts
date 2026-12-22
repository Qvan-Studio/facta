import { describe, expect, it } from "vitest";
import type { EvalDataset, EvalQuery } from "../src/backend.ts";
import { selectSplit, splitQueries, SPLIT_VERSION } from "../src/split.ts";

interface Q {
  readonly queryId: string;
  readonly questionType: string;
}

const make = (type: string, n: number): Q[] => Array.from({ length: n }, (_, i) => ({ queryId: `${type}-${i}`, questionType: type }));
const queries = [...make("alpha", 7), ...make("beta", 10), ...make("gamma", 1)];
const ids = (list: readonly Q[]) => list.map((q) => q.queryId);
const sorted = (list: readonly Q[]) => ids(list).sort();

describe("splitQueries", () => {
  it("splits every question type in half, the odd one to test", () => {
    const { dev, test } = splitQueries(queries);
    const count = (list: readonly Q[], type: string) => list.filter((q) => q.questionType === type).length;
    expect([count(dev, "alpha"), count(test, "alpha")]).toEqual([3, 4]);
    expect([count(dev, "beta"), count(test, "beta")]).toEqual([5, 5]);
    expect([count(dev, "gamma"), count(test, "gamma")]).toEqual([0, 1]);
  });

  it("is disjoint and complete", () => {
    const { dev, test } = splitQueries(queries);
    expect(ids(dev).filter((id) => ids(test).includes(id))).toEqual([]);
    expect([...ids(dev), ...ids(test)].sort()).toEqual(sorted(queries));
  });

  it("does not depend on the order of the input", () => {
    const reversed = splitQueries([...queries].reverse());
    expect(sorted(reversed.dev)).toEqual(sorted(splitQueries(queries).dev));
  });

  // Not "adding a query never moves another" (#18's wording): halving a hash order cannot promise that.
  it("moves at most one query of the added query's type, and none of another type", () => {
    const before = splitQueries(queries);
    for (let i = 0; i < 40; i++) {
      const after = splitQueries([...queries, { queryId: `extra-${i}`, questionType: "beta" }]);
      const moved = ids(before.dev).filter((id) => !ids(after.dev).includes(id));
      const gained = ids(after.dev).filter((id) => !ids(before.dev).includes(id) && id !== `extra-${i}`);
      expect(moved.length + gained.length).toBeLessThanOrEqual(1);
      expect([...moved, ...gained].every((id) => id.startsWith("beta-"))).toBe(true);
    }
  });

  it("assigns six made-up ids as recorded (changing this changes the split version)", () => {
    const six = ["q-ant", "q-bee", "q-cat", "q-dog", "q-eel", "q-fox"].map((queryId) => ({ queryId, questionType: "t" }));
    expect(sorted(splitQueries(six).dev)).toEqual(["q-cat", "q-eel", "q-fox"]);
  });
});

describe("selectSplit", () => {
  const dataset: EvalDataset = {
    memories: [],
    queries: queries.map(
      (q): EvalQuery => ({ ...q, text: q.queryId, scopes: ["global"], now: "2023-01-01T00:00:00.000Z", relevant: [] }),
    ),
  };

  it("keeps the whole dataset and reports no split for 'all'", () => {
    expect(selectSplit(dataset, "all")).toEqual({ dataset });
  });

  it("filters the queries and records which ones ran", () => {
    const { dataset: dev, split } = selectSplit(dataset, "dev");
    expect(sorted(dev.queries)).toEqual(sorted(splitQueries(queries).dev));
    expect(split).toEqual({ version: SPLIT_VERSION, name: "dev", queries: dev.queries.length, idsSha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(selectSplit(dataset, "test").split?.idsSha256).not.toBe(split?.idsSha256);
  });

  it("rejects an unknown name", () => {
    expect(() => selectSplit(dataset, "train")).toThrow(/dev, test or all/);
  });
});
