import { describe, expect, it } from "vitest";
import type { Candidate } from "../../../src/core/ranking/candidate.ts";
import { DEFAULT_RECENCY } from "../../../src/core/ranking/boosts.ts";
import { rankCandidates } from "../../../src/core/ranking/rank.ts";
import { MIN_VECTOR_SIMILARITY } from "../../../src/core/ranking/thresholds.ts";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const REPO = "repo:acme/widgets" as const;

let seq = 0;
function cand(over: Partial<Candidate> = {}): Candidate {
  seq += 1;
  return Object.freeze({
    id: `00000000-0000-7000-8000-${String(seq).padStart(12, "0")}`,
    scope: "global",
    pinned: false,
    createdAt: NOW,
    vectorRank: 1,
    vectorSimilarity: 0.9,
    textRank: 1,
    useCount: 0,
    lastActiveAt: NOW,
    ...over,
  });
}
const opts = { now: NOW, currentScope: null, limit: 10 } as const;
const ids = (xs: readonly { id: string }[]): string[] => xs.map((x) => x.id);

describe("rankCandidates", () => {
  it("drops a sub-threshold vector match but keeps its keyword hit", () => {
    const c = cand({ vectorSimilarity: MIN_VECTOR_SIMILARITY - 0.01, textRank: 2 });
    const [r] = rankCandidates([c], opts);
    expect(r?.id).toBe(c.id);
    expect(r?.rrf).toBeGreaterThan(0);
    const textOnly = rankCandidates([cand({ vectorRank: null, vectorSimilarity: null, textRank: 2 })], opts);
    expect(r?.rrf).toBeCloseTo(textOnly[0]?.rrf ?? -1, 12);
  });

  it("keeps a vector match exactly at the minimum", () => {
    const c = cand({ vectorSimilarity: MIN_VECTOR_SIMILARITY, textRank: null });
    expect(ids(rankCandidates([c], opts))).toEqual([c.id]);
  });

  it("drops a candidate with no surviving rank", () => {
    const gone = cand({ vectorSimilarity: MIN_VECTOR_SIMILARITY - 0.01, textRank: null });
    const nullSim = cand({ vectorSimilarity: null, textRank: null });
    const none = cand({ vectorRank: null, vectorSimilarity: null, textRank: null });
    expect(rankCandidates([gone, nullSim, none], opts)).toEqual([]);
  });

  it("ranks a repo memory above a global one when in that repo, not when scope is null", () => {
    const repo = cand({ scope: REPO });
    const glob = cand({ scope: "global" });
    expect(ids(rankCandidates([glob, repo], { ...opts, currentScope: REPO }))).toEqual([repo.id, glob.id]);
    const flat = rankCandidates([glob, repo], opts);
    expect(flat[0]?.score).toBeCloseTo(flat[1]?.score ?? -1, 12);
  });

  it("ranks pinned above unpinned at equal ranks", () => {
    const pinned = cand({ pinned: true });
    const plain = cand();
    expect(ids(rankCandidates([plain, pinned], opts))).toEqual([pinned.id, plain.id]);
  });

  it("ranks recently active above old at equal ranks", () => {
    const old = cand({ lastActiveAt: NOW - 365 * DAY });
    const fresh = cand({ lastActiveAt: NOW - DAY });
    expect(ids(rankCandidates([old, fresh], opts))).toEqual([fresh.id, old.id]);
  });

  it("breaks score ties by lastActiveAt desc then id asc", () => {
    const flat = { halfLifeDays: 30, minFactor: 1 };
    const a = cand({ id: "a", lastActiveAt: NOW - 2 * DAY });
    const b = cand({ id: "b", lastActiveAt: NOW - DAY });
    const c = cand({ id: "c", lastActiveAt: NOW - DAY });
    expect(ids(rankCandidates([c, a, b], { ...opts, recency: flat }))).toEqual(["b", "c", "a"]);
  });

  it("honours limit", () => {
    const xs = [cand({ textRank: 1 }), cand({ textRank: 2 }), cand({ textRank: 3 })];
    expect(rankCandidates(xs, { ...opts, limit: 2 })).toHaveLength(2);
    expect(rankCandidates(xs, { ...opts, limit: 0 })).toEqual([]);
  });

  it("options.recency changes the order of an old and a new candidate", () => {
    const old = cand({ lastActiveAt: NOW - 100 * DAY, vectorRank: 1, textRank: 1 });
    const fresh = cand({ lastActiveAt: NOW, vectorRank: 3, textRank: 3 });
    expect(ids(rankCandidates([old, fresh], { ...opts, recency: { halfLifeDays: 30, minFactor: 0 } })))
      .toEqual([fresh.id, old.id]);
    expect(ids(rankCandidates([old, fresh], { ...opts, recency: { halfLifeDays: 30, minFactor: 1 } })))
      .toEqual([old.id, fresh.id]);
    expect(DEFAULT_RECENCY.minFactor).toBeGreaterThan(0);
  });

  it("honours custom weights and minVectorSimilarity", () => {
    const c = cand({ vectorSimilarity: 0.6, textRank: null });
    expect(rankCandidates([c], { ...opts, minVectorSimilarity: 0.7 })).toEqual([]);
    const [r] = rankCandidates([c], { ...opts, weights: { vector: 1, text: 1, k: 0 } });
    expect(r?.rrf).toBeCloseTo(1, 12);
  });

  it("leaves a frozen input untouched and returns new objects", () => {
    const xs = Object.freeze([cand({ textRank: 2 }), cand({ textRank: 1 })]);
    const out = rankCandidates(xs, opts);
    expect(out).not.toBe(xs);
    expect(out[0]).not.toBe(xs[1]);
    expect(xs.map((x) => x.textRank)).toEqual([2, 1]);
  });
});
