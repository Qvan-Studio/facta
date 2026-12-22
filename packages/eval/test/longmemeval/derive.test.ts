import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildEvalDataset } from "../../src/longmemeval/derive.ts";
import { rawDatasetSchema } from "../../src/longmemeval/raw-schema.ts";

const raw = rawDatasetSchema.parse(JSON.parse(readFileSync(new URL("../fixtures/mini-longmemeval.json", import.meta.url), "utf8")));

describe("buildEvalDataset", () => {
  const derived = buildEvalDataset(raw, { seed: 1, targetSize: 12 });
  const ids = derived.dataset.memories.map((m) => m.evalId);

  it("drops abstention questions and counts them", () => {
    expect(derived.dataset.queries.map((q) => q.queryId)).toEqual(["q1", "q2", "q3"]);
    expect(derived.excludedAbstention).toBe(1);
  });

  it("turns has_answer turns into evidence memories, first occurrence winning", () => {
    expect(derived.evidenceMemories).toBe(3);
    expect(ids).toEqual(expect.arrayContaining(["sA#0", "sB#0", "sB#2"]));
    const sb0 = derived.dataset.memories.find((m) => m.evalId === "sB#0");
    expect(sb0).toEqual({
      evalId: "sB#0",
      text: "The deploy job runs on Fridays",
      scope: "global",
      createdAt: "2023-03-05T18:30:00.000Z",
    });
  });

  it("builds queries with sorted relevant ids, global scope and the question date", () => {
    const q3 = derived.dataset.queries.find((q) => q.queryId === "q3");
    expect(q3).toEqual({
      text: "When does the deploy job run now?",
      scopes: ["global"],
      now: "2023-04-12T07:45:00.000Z",
      queryId: "q3",
      questionType: "knowledge-update",
      relevant: ["sB#0", "sB#2"],
    });
    expect(derived.dataset.queries.find((q) => q.queryId === "q2")?.relevant).toEqual(["sB#0", "sB#2"]);
  });

  it("never uses a turn from an answer session as a distractor, including abstention ones", () => {
    expect(ids.filter((id) => id.startsWith("sD#"))).toEqual([]);
    expect(ids).not.toContain("sA#1");
    expect(ids).not.toContain("sB#1");
  });

  it("excludes too-short, too-long and duplicate-text distractors", () => {
    expect(ids).not.toContain("d1#0"); // "ok"
    expect(ids).not.toContain("d3#0"); // over 2,000 characters
    expect(ids).toContain("d1#1");
    expect(ids).not.toContain("d2#0"); // same text as d1#1; the smaller id is kept
  });

  it("fills the store to exactly the target size, sorted by evalId", () => {
    expect(derived.dataset.memories).toHaveLength(12);
    expect(ids).toEqual([...ids].sort());
    const smaller = buildEvalDataset(raw, { seed: 1, targetSize: 8 });
    expect(smaller.dataset.memories).toHaveLength(8);
    expect(smaller.evidenceMemories).toBe(3);
  });

  it("every relevant id is a memory in the store", () => {
    for (const q of derived.dataset.queries) {
      expect(q.relevant.length).toBeGreaterThan(0);
      for (const id of q.relevant) expect(ids).toContain(id);
    }
  });

  it("is deterministic for a seed and differs for another seed", () => {
    const a = buildEvalDataset(raw, { seed: 1, targetSize: 8 });
    const b = buildEvalDataset(raw, { seed: 1, targetSize: 8 });
    const c = buildEvalDataset(raw, { seed: 2, targetSize: 8 });
    expect(a.derivedSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(a.derivedSha256).toBe(b.derivedSha256);
    expect(a.derivedSha256).not.toBe(c.derivedSha256);
  });

  it("throws when a kept question has no evidence turn, instead of scoring it 0", () => {
    const stripped = raw.map((instance) =>
      instance.question_id === "q1"
        ? {
            ...instance,
            haystack_sessions: instance.haystack_sessions.map((turns) =>
              turns.map(({ role, content }) => ({ role, content })),
            ),
          }
        : instance,
    );
    expect(() => buildEvalDataset(stripped, { seed: 1, targetSize: 11 })).toThrow(/q1.*no has_answer/);
  });

  it("throws when the target size exceeds the available candidates", () => {
    expect(() => buildEvalDataset(raw, { seed: 1, targetSize: 13 })).toThrow(/not enough/i);
  });

  it("keeps the declared seed in the result", () => {
    expect(derived.seed).toBe(1);
  });
});
