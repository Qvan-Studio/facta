import { describe, expect, it } from "vitest";
import { createBruteForceBackend } from "../../../src/bench/backends/brute-force.ts";
import { BENCH_NOW } from "../../../src/bench/budgets.ts";
import type { BenchMemory } from "../../../src/bench/types.ts";

function mem(id: string, scope: string, vector: number[]): BenchMemory {
  return { id, text: id, scope, pinned: false, createdAt: BENCH_NOW, vector: Float32Array.from(vector) };
}
const corpus = [
  mem("bench-00000", "global", [1, 0, 0]),
  mem("bench-00001", "repo:acme/project-01", [0, 1, 0]),
  mem("bench-00002", "repo:acme/project-02", [0, 1, 0]),
  mem("bench-00003", "global", [0.6, 0.8, 0]),
];
const query = (vector: number[], scopes: string[]) => ({
  text: "q",
  vector: Float32Array.from(vector),
  scopes,
  now: BENCH_NOW,
});

describe("brute-force backend", () => {
  it("returns the memory whose vector equals the query first", async () => {
    const b = createBruteForceBackend();
    await b.load(corpus);
    const ids = await b.searchAndRank(query([0, 1, 0], ["repo:acme/project-01", "global"]), 3);
    expect(ids[0]).toBe("bench-00001");
    expect(ids).toEqual(["bench-00001", "bench-00003", "bench-00000"]);
  });

  it("never returns out-of-scope memories", async () => {
    const b = createBruteForceBackend();
    await b.load(corpus);
    const ids = await b.searchAndRank(query([0, 1, 0], ["global"]), 10);
    expect(ids).not.toContain("bench-00001");
    expect(ids).not.toContain("bench-00002");
  });

  it("returns at most k ids and breaks ties by id ascending", async () => {
    const b = createBruteForceBackend();
    await b.load(corpus);
    const ids = await b.searchAndRank(query([0, 1, 0], ["repo:acme/project-01", "repo:acme/project-02"]), 1);
    expect(ids).toEqual(["bench-00001"]);
  });
});
