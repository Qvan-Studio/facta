import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PAIR_LABELS, PAIRS_PATH, parsePairs, splitPairs } from "../../src/calibrate/pair-set.ts";

const pairs = parsePairs(readFileSync(PAIRS_PATH, "utf8"));
const count = (list: readonly { label: string }[], label: string) => list.filter((p) => p.label === label).length;

describe("similarity-pairs.v1.jsonl", () => {
  it("has at least 100 pairs for each label", () => {
    for (const label of PAIR_LABELS) expect(count(pairs, label)).toBeGreaterThanOrEqual(100);
  });

  it("has unique ids", () => {
    expect(new Set(pairs.map((p) => p.id)).size).toBe(pairs.length);
  });

  it("never pairs a text with itself and never reuses a text", () => {
    const texts = pairs.flatMap((p) => [p.a, p.b]).map((t) => t.toLowerCase());
    expect(pairs.filter((p) => p.a === p.b)).toEqual([]);
    expect(texts.filter((t, i) => texts.indexOf(t) !== i)).toEqual([]);
  });
});

describe("parsePairs", () => {
  const line = (over: object) => JSON.stringify({ id: "p0001", a: "one", b: "two", label: "related", ...over });

  it("names the line that is not a valid pair", () => {
    expect(() => parsePairs(`${line({})}\n${line({ label: "same" })}\n`)).toThrow(/line 2/);
    expect(() => parsePairs(`${line({ extra: 1 })}\n`)).toThrow(/line 1/);
    expect(() => parsePairs("not json\n")).toThrow(/line 1/);
  });
});

describe("splitPairs", () => {
  it("halves every label, deterministically and independently of input order", () => {
    const { dev, test } = splitPairs(pairs);
    for (const label of PAIR_LABELS) expect(count(dev, label)).toBe(Math.floor(count(pairs, label) / 2));
    expect(dev.length + test.length).toBe(pairs.length);
    const again = splitPairs([...pairs].reverse()).dev.map((p) => p.id).sort();
    expect(again).toEqual(dev.map((p) => p.id).sort());
  });

  it("assigns six made-up ids as recorded (changing this changes the pair split)", () => {
    const six = [1, 2, 3, 4, 5, 6].map((n) => ({ id: `p000${n}`, a: "a", b: "b", label: "related" as const }));
    expect(splitPairs(six).dev.map((p) => p.id)).toEqual(["p0001", "p0002", "p0003"]);
  });
});
