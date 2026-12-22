import { describe, expect, it } from "vitest";
import { collectCandidates, searchRanked, type SearchRankedInput } from "../../src/app/search-ranked.ts";
import { rankCandidates, type RankOptions } from "../../src/core/ranking/index.ts";
import { withUsage } from "../contract/memory-service/harness.ts";
import { CTX, SCOPE, makeService } from "./support.ts";

const TEXTS = [
  "Run the linter before every commit",
  "The linter config lives in the repository root",
  "Commit messages follow conventional commits",
];
const input: SearchRankedInput = {
  text: "linter commit",
  scopes: [SCOPE, "global"],
  currentScope: SCOPE,
  limit: 5,
  now: Date.UTC(2026, 0, 2),
};

async function seeded() {
  const { deps, service } = makeService();
  const ids: string[] = [];
  for (const [i, text] of TEXTS.entries()) {
    deps.clock.setWallMs(Date.UTC(2025, i * 3, 1));
    ids.push((await service.remember(CTX, { text, scope: SCOPE, source: "agent" })).id);
  }
  deps.clock.setWallMs(input.now);
  return { deps, service, ids };
}

const idsOf = async (deps: Parameters<typeof searchRanked>[0], extra: Partial<SearchRankedInput> = {}) =>
  (await searchRanked(deps, { ...input, ...extra })).ranked.map((c) => c.id);

describe("searchRanked", () => {
  it("ranks in the same order as recall", async () => {
    const { deps, service } = await seeded();
    const before = await idsOf(deps);
    const recalled = await service.recall(CTX, { query: input.text, currentScope: SCOPE });
    expect(before).toHaveLength(3);
    expect(recalled.memories.map((m) => m.id)).toEqual(before);
  });

  it("writes nothing: no usage and no op", async () => {
    const { deps, ids } = await seeded();
    const opsBefore = (await deps.store.ops.since({}, 1000)).ops.length;
    await searchRanked(deps, input);
    expect((await deps.store.ops.since({}, 1000)).ops).toHaveLength(opsBefore);
    expect([...(await deps.store.usage.usage(ids)).values()].map((u) => u.useCount)).toEqual([0, 0, 0]);
  });

  type Tuning = Partial<Pick<RankOptions, "weights" | "recency" | "minVectorSimilarity">>;

  it.each<[string, Tuning]>([
    ["weights", { weights: { vector: 0, text: 1, k: 60 } }],
    ["recency", { recency: { halfLifeDays: 30, minFactor: 0.01 } }],
    ["minVectorSimilarity", { minVectorSimilarity: 1.1 }],
  ])("applies the %s it is given", async (_name, option) => {
    const { deps } = await seeded();
    const { candidates } = await collectCandidates(deps, input);
    const tuned = (await searchRanked(deps, { ...input, ...option })).ranked;
    expect(tuned).toEqual(rankCandidates(candidates, { now: input.now, currentScope: input.currentScope, limit: input.limit, ...option }));
    expect(tuned).not.toEqual((await searchRanked(deps, input)).ranked);
  });

  it("lets a strong recency decay put the newest memory first", async () => {
    const { deps, ids } = await seeded();
    const off = await idsOf(deps, { recency: { halfLifeDays: 30, minFactor: 1 } });
    const strong = await idsOf(deps, { recency: { halfLifeDays: 30, minFactor: 0.001 } });
    expect(off[0]).toBe(ids[0]);
    expect(strong[0]).toBe(ids[2]);
  });

  it("does not embed when a vector or null is given", async () => {
    const { deps } = await seeded();
    let calls = 0;
    const embedder = { ...deps.embedder, embed: (t: readonly string[]) => (calls++, deps.embedder.embed(t)) };
    const [vector] = await deps.embedder.embed([input.text]);
    const given = await searchRanked({ ...deps, embedder }, { ...input, vector: vector! });
    const none = await searchRanked({ ...deps, embedder }, { ...input, vector: null });
    expect(calls).toBe(0);
    expect(given.keywordOnly).toBe(false);
    expect(none.keywordOnly).toBe(true);
    expect(none.ranked.every((c) => c.vectorSimilarity === null)).toBe(true);
  });

  it.each([
    ["a rejection", () => Promise.reject(new Error("no model"))],
    ["an invalid vector", () => Promise.resolve([new Float32Array(3)])],
  ])("falls back to keyword only on %s from the embedder", async (_name, embed) => {
    const { deps } = await seeded();
    const result = await searchRanked({ ...deps, embedder: { ...deps.embedder, embed } }, input);
    expect(result.keywordOnly).toBe(true);
    expect(result.ranked).not.toEqual([]);
  });

  it("flags an unreadable usage store and still ranks", async () => {
    const { deps } = await seeded();
    const store = withUsage(deps.store, { usage: () => Promise.reject(new Error("locked")) });
    const result = await collectCandidates({ ...deps, store }, input);
    expect(result.usageUnreadable).toBe(true);
    expect(result.candidates).toHaveLength(3);
    expect((await collectCandidates(deps, input)).usageUnreadable).toBe(false);
  });
});
