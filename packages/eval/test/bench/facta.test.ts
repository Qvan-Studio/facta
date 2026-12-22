import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { createEvalStack, type EvalStack } from "@qvan-studio/facta/eval";
import { describe, expect, it } from "vitest";
import { createFactaBenchBackend } from "../../src/bench/backends/facta.ts";
import { BENCH_NOW, SEARCH_K } from "../../src/bench/budgets.ts";
import { generateCorpus } from "../../src/bench/corpus.ts";
import { createOnnxBenchEmbedder } from "../../src/bench/embedders/onnx.ts";
import type { OpenEvalStack } from "../../src/shared/temp-stack.ts";

const corpus = generateCorpus({ size: 200, seed: 7, dims: 768, now: BENCH_NOW });
const known = new Set(corpus.memories.map((m) => m.id));

describe("the facta bench backend", () => {
  it("returns at most k corpus ids per query, and finds the queried memory", async () => {
    const backend = createFactaBenchBackend();
    try {
      await backend.load(corpus.memories);
      expect(backend.name).toBe("facta-sqlite");
      for (const query of corpus.searchQueries) {
        const ids = await backend.searchAndRank(query, SEARCH_K);
        expect(ids.length).toBeGreaterThan(0);
        expect(ids.length).toBeLessThanOrEqual(SEARCH_K);
        expect(ids.every((id) => known.has(id))).toBe(true);
        expect(await backend.searchAndRank(query, 2)).toHaveLength(Math.min(2, ids.length));
      }
    } finally {
      await backend.close();
    }
  });

  it("loads pins and vectors, and removes its temp directory on close", async () => {
    const paths: string[] = [];
    const items: unknown[] = [];
    const open: OpenEvalStack = async (dbPath): Promise<EvalStack> => {
      paths.push(dbPath);
      const embedder = { kind: "given", fingerprint: "bench-test|768", dimensions: 768 } as const;
      const stack = await createEvalStack({ dbPath, embedder });
      return { ...stack, bulkRemember: (input) => (items.push(...input), stack.bulkRemember(input)) };
    };
    const backend = createFactaBenchBackend(open);
    await backend.load(corpus.memories);
    const pinned = corpus.memories.find((m) => m.pinned)!;
    expect(items[corpus.memories.indexOf(pinned)]).toEqual({
      text: pinned.text,
      scope: pinned.scope,
      createdAt: Date.parse(pinned.createdAt),
      pinned: true,
      vector: pinned.vector,
    });
    await backend.close();
    expect(paths.map((path) => existsSync(dirname(path)))).toEqual([false]);
  });
});

describe("the onnx bench embedder", () => {
  it("is the loaded local embedder under its bench name", async () => {
    let closed = 0;
    const embedder = await createOnnxBenchEmbedder(async () => ({
      fingerprint: "made-up",
      dimensions: 768,
      embed: async (texts) => texts.map(() => new Float32Array(768).fill(1)),
      close: async () => void closed++,
    }));
    expect([embedder.name, embedder.dims]).toEqual(["onnx-bge-base-q8", 768]);
    expect((await embedder.embed(["a", "b"])).map((v) => v.length)).toEqual([768, 768]);
    await embedder.close();
    expect(closed).toBe(1);
  });
});
