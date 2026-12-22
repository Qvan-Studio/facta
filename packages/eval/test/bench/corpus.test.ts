import { describe, expect, it } from "vitest";
import { BENCH_NOW } from "../../src/bench/budgets.ts";
import { generateCorpus } from "../../src/bench/corpus.ts";
import { makeVocabulary } from "../../src/bench/vocabulary.ts";

const small = { size: 200, seed: 7, dims: 16, now: BENCH_NOW };

describe("generateCorpus", () => {
  it("honours the size and gives unique ids", () => {
    const corpus = generateCorpus(small);
    expect(corpus.memories).toHaveLength(200);
    expect(new Set(corpus.memories.map((m) => m.id)).size).toBe(200);
    expect(corpus.memories[42]?.id).toBe("bench-00042");
    expect(corpus.searchQueries).toHaveLength(200);
    expect(corpus.embedTexts).toHaveLength(100);
  });

  it("is deterministic for a seed and differs across seeds", () => {
    const a = generateCorpus(small);
    const b = generateCorpus(small);
    expect(b).toEqual(a);
    expect(generateCorpus({ ...small, seed: 8 }).sha256).not.toBe(a.sha256);
  });

  it("produces unit-norm vectors of the requested dims", () => {
    const corpus = generateCorpus(small);
    const vectors = [...corpus.memories, ...corpus.searchQueries].map((x) => x.vector);
    for (const v of vectors) {
      expect(v).toHaveLength(16);
      const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
      expect(Math.abs(norm - 1)).toBeLessThan(1e-5);
    }
  });

  it("uses about 30% global scope and only made-up repo scopes", () => {
    const { memories } = generateCorpus({ ...small, size: 2000 });
    const share = memories.filter((m) => m.scope === "global").length / 2000;
    expect(Math.abs(share - 0.3)).toBeLessThan(0.05);
    for (const m of memories) expect(m.scope).toMatch(/^(global|repo:acme\/project-(0\d|1\d))$/);
  });

  it("builds text only from vocabulary words, in range", () => {
    const vocab = new Set(makeVocabulary());
    const corpus = generateCorpus(small);
    for (const text of [...corpus.memories.map((m) => m.text), ...corpus.embedTexts]) {
      const words = text.split(" ");
      expect(words.length).toBeGreaterThanOrEqual(5);
      expect(words.length).toBeLessThanOrEqual(40);
      for (const w of words) expect(vocab.has(w)).toBe(true);
    }
  });

  it("keeps createdAt within the 365 days before now, and pins roughly 2%", () => {
    const { memories } = generateCorpus({ ...small, size: 2000 });
    const now = Date.parse(BENCH_NOW);
    for (const m of memories) {
      const t = Date.parse(m.createdAt);
      expect(t).toBeLessThanOrEqual(now);
      expect(t).toBeGreaterThanOrEqual(now - 365 * 86_400_000);
    }
    expect(memories.filter((m) => m.pinned).length).toBeLessThan(80);
  });

  it("targets a query's scopes at its source memory plus global, deduplicated", () => {
    const { searchQueries } = generateCorpus(small);
    for (const q of searchQueries) {
      expect(new Set(q.scopes).size).toBe(q.scopes.length);
      expect(q.scopes).toContain("global");
      expect(q.now).toBe(BENCH_NOW);
    }
  });

  it("matches the golden hash on every OS", () => {
    const { sha256 } = generateCorpus({ size: 50, seed: 1, dims: 8, now: BENCH_NOW });
    expect(sha256).toBe("79cc88e1100c4fc1e79109153bd2d9f379c798829ab7a29a9fa543a409279aa0");
  });
});

describe("makeVocabulary", () => {
  it("has 3000 unique words", () => {
    const vocab = makeVocabulary();
    expect(vocab).toHaveLength(3000);
    expect(new Set(vocab).size).toBe(3000);
  });
});
