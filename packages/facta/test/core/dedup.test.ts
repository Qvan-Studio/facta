import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MAX_TAGS,
  decideRemember,
  mayRevise,
  mergeAttributes,
  normalizeTags,
  type MemoryAttributes,
} from "../../src/core/dedup.ts";
import { memoryContentSchema } from "../../src/core/op/schemas.ts";
import type { MemoryKind, MemorySource } from "../../src/core/op/types.ts";
import {
  DEDUP_SIMILARITY,
  MAX_SIMILAR,
  RELATED_SIMILARITY,
} from "../../src/core/ranking/thresholds.ts";

const m = (id: string, similarity: number) => ({ id, similarity });

describe("decideRemember", () => {
  it("is new with no matches", () => {
    expect(decideRemember([])).toEqual({ kind: "new", related: [], similar: [] });
  });

  it("revises a match at the dedup threshold", () => {
    const hit = m("a", DEDUP_SIMILARITY);
    expect(decideRemember([hit])).toEqual({ kind: "revise", prev: hit, related: [] });
  });

  it("is new, with the match related, just under the threshold", () => {
    expect(decideRemember([m("a", DEDUP_SIMILARITY - 0.0001)])).toEqual({ kind: "new", related: ["a"], similar: ["a"] });
  });

  it("picks the highest similarity above the threshold; only [related, dedup) ids are related", () => {
    const d = decideRemember([m("a", 0.98), m("b", 0.99), m("c", 0.85), m("d", 0.5)]);
    expect(d).toEqual({ kind: "revise", prev: m("b", 0.99), related: ["c"] });
  });

  it("lists related ids by similarity desc, bounded below by RELATED_SIMILARITY", () => {
    const d = decideRemember([m("lo", RELATED_SIMILARITY), m("x", RELATED_SIMILARITY - 0.001), m("hi", 0.9)]);
    expect(d.related).toEqual(["hi", "lo"]);
  });

  it("lists a match as similar from 0.70 up, and not just under it", () => {
    expect(decideRemember([m("a", 0.7)])).toMatchObject({ kind: "new", similar: ["a"] });
    expect(decideRemember([m("a", 0.6999)])).toMatchObject({ kind: "new", similar: [] });
  });

  it("lists at most MAX_SIMILAR ids, most similar first", () => {
    const d = decideRemember([m("c", 0.8), m("a", 0.95), m("d", 0.75), m("b", 0.9)]);
    expect(MAX_SIMILAR).toBe(3);
    expect(d).toMatchObject({ kind: "new", similar: ["a", "b", "c"] });
  });

  it("has no similar ids on a revise", () => {
    expect(decideRemember([m("a", 1), m("b", 0.8)])).not.toHaveProperty("similar");
  });

  it("lets the higher id win an equal-similarity tie", () => {
    const d = decideRemember([m("a", 0.97), m("b", 0.97)]);
    expect(d.kind === "revise" && d.prev.id).toBe("b");
  });

  it("honours a custom threshold", () => {
    expect(decideRemember([m("a", 0.9)], 0.9).kind).toBe("revise");
  });

  it.each([Number.NaN, 1.5, -1.5])("throws RangeError for similarity %s", (bad) => {
    expect(() => decideRemember([m("a", bad)])).toThrow(RangeError);
  });

  it("does not mutate a frozen input", () => {
    const input = Object.freeze([Object.freeze(m("a", 0.9)), Object.freeze(m("b", 0.99))]);
    expect(decideRemember(input).kind).toBe("revise");
  });
});

describe("normalizeTags", () => {
  const distinct20 = Array.from({ length: 20 }, (_, i) => `tag-${String(i).padStart(2, "0")}`);
  it.each([
    ["case, whitespace and duplicates", [" Build Tools ", "C++", "build-tools"], ["build-tools", "c-"], 0],
    ["unicode letters become dashes", ["café"], ["caf-"], 0],
    ["leading dashes are stripped", ["--abc", "-"], ["abc"], 1],
    ["a 60-char tag is cut to 48", ["a".repeat(60)], ["a".repeat(48)], 0],
    ["empty after sanitizing counts as dropped", ["", "   ", "***", "ok"], ["ok"], 3],
    ["20 distinct tags keep 16 and drop 4", distinct20, distinct20.slice(0, 16), 4],
    ["duplicates after sanitizing do not count", ["A", "a", " a "], ["a"], 0],
    ["sorted with plain comparison", ["b", "a", "B2", "a1"], ["a", "a1", "b", "b2"], 0],
    ["empty input", [], [], 0],
  ] as const)("%s", (_name, input, tags, dropped) => {
    expect(normalizeTags(input)).toEqual({ tags, dropped });
  });

  it("always produces tags that pass the content schema", async () => {
    await fc.assert(
      fc.property(fc.array(fc.string({ unit: "binary" }), { maxLength: 40 }), (raw) => {
        const { tags, dropped } = normalizeTags(raw);
        expect(tags.length).toBeLessThanOrEqual(MAX_TAGS);
        expect(dropped).toBeGreaterThanOrEqual(0);
        for (const t of tags) expect(t).toMatch(/^[a-z0-9][a-z0-9-]{0,47}$/);
        expect([...tags]).toEqual([...new Set(tags)].sort());
        const parsed = memoryContentSchema.safeParse({ text: "x", scope: "global", kind: "fact", tags });
        expect(parsed.success).toBe(true);
      }),
    );
  });
});

describe("mergeAttributes", () => {
  const prev: MemoryAttributes = Object.freeze({ kind: "decision", tags: Object.freeze(["a", "b"]), source: "agent" });

  it.each([
    ["kind given", "gotcha", "gotcha"],
    ["kind omitted keeps the previous kind", undefined, "decision"],
  ] as const)("%s", (_name, next, expected) => {
    const merged = mergeAttributes(prev, { ...(next ? { kind: next } : {}), tags: [], source: "agent" });
    expect(merged.kind).toBe(expected);
  });

  it("merges overlapping tags", () => {
    const merged = mergeAttributes(prev, Object.freeze({ tags: Object.freeze(["B", "c"]), source: "agent" as const }));
    expect(merged).toMatchObject({ tags: ["a", "b", "c"], droppedTags: 0 });
  });

  it("reports tags cut past the limit", () => {
    const many = Array.from({ length: 16 }, (_, i) => `t${String(i).padStart(2, "0")}`);
    const merged = mergeAttributes(prev, { tags: many, source: "agent" });
    expect(merged.tags).toHaveLength(MAX_TAGS);
    expect(merged.droppedTags).toBe(2);
  });

  const sources: readonly MemorySource[] = ["manual", "agent", "extracted"];
  const cases = sources.flatMap((p) =>
    sources.map((n) => [p, n, p === "manual" || n === "manual" ? "manual" : n] as const),
  );
  it.each(cases)("source prev=%s next=%s gives %s", (p, n, expected) => {
    const kind: MemoryKind = "fact";
    expect(mergeAttributes({ kind, tags: [], source: p }, { tags: [], source: n }).source).toBe(expected);
  });
});

describe("mayRevise", () => {
  it.each([
    ["manual", "manual", true],
    ["manual", "agent", true],
    ["manual", "extracted", false],
    ["agent", "manual", true],
    ["agent", "agent", true],
    ["agent", "extracted", true],
    ["extracted", "manual", true],
    ["extracted", "agent", true],
    ["extracted", "extracted", true],
  ] as const)("prev=%s next=%s gives %s", (prev, next, expected) => {
    expect(mayRevise(prev, next)).toBe(expected);
  });
});
