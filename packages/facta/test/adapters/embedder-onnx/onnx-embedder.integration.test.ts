import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BGE_BASE_Q8,
  checkModelFiles,
  createOnnxEmbedder,
  ensureModel,
  fingerprintOf,
} from "../../../src/adapters/embedder-onnx/index.ts";

const GOLDEN_MIN_COSINE = 0.98;

// Real model: needs FACTA_HOME and about 110 MB of download the first time. The `ci` job leaves
// FACTA_MODEL_TESTS unset, so this file skips there; the `embedder` job sets it.
const enabled = Boolean(process.env.FACTA_MODEL_TESTS);

interface Golden {
  readonly dimensions: number;
  readonly items: readonly { readonly text: string; readonly vector: readonly number[] }[];
}

const GOLDEN = JSON.parse(
  readFileSync(new URL("../../fixtures/embedder/bge-base-golden.json", import.meta.url), "utf8"),
) as Golden;

const cosine = (a: Float32Array, b: ArrayLike<number>): number => {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot; // both sides are unit length
};

describe.skipIf(!enabled)("onnx embedder with the real model", () => {
  const modelsDir = join(process.env.FACTA_HOME ?? "", "models");
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    expect(process.env.FACTA_HOME, "FACTA_HOME must be set").toBeTruthy();
    await ensureModel(modelsDir);
  }, 10 * 60 * 1000);

  afterAll(() => {
    globalThis.fetch = realFetch;
  });

  it("has the pinned fingerprint and a complete model on disk", async () => {
    expect(await checkModelFiles(modelsDir)).toBe("ok");
    expect(createOnnxEmbedder({ modelsDir }).fingerprint).toBe(fingerprintOf(BGE_BASE_Q8));
  });

  it("loads and embeds with the network unreachable", async () => {
    globalThis.fetch = () => {
      throw new Error("network access is not allowed in this test");
    };
    try {
      const embedder = createOnnxEmbedder({ modelsDir });
      const [vector] = await embedder.embed(["Use pnpm in this repo"]);
      expect(vector).toHaveLength(768);
    } finally {
      globalThis.fetch = realFetch;
    }
  }, 120_000);

  it("returns unit-length, deterministic 768-dimension vectors", async () => {
    const embedder = createOnnxEmbedder({ modelsDir });
    const texts = ["Use pnpm in this repo", "Dates in the UI use the ISO 8601 format"];

    const first = await embedder.embed(texts);
    const second = await embedder.embed(texts);

    expect(first).toHaveLength(2);
    for (const vector of first) {
      expect(vector).toHaveLength(768);
      expect(Math.abs(Math.hypot(...vector) - 1)).toBeLessThan(1e-4);
    }
    expect(second.map((v) => [...v])).toEqual(first.map((v) => [...v]));
  }, 120_000);

  // q8 against the fp32 reference, measured 2026-12-21: 0.9908-0.9916 on macOS arm64, 0.9890 at
  // worst on Linux x64 (the int8 kernels differ by CPU). Mean pooling instead of CLS scores
  // 0.965-0.974, so this bound still catches wrong pooling, a wrong model or a broken tokenizer.
  it(`matches the fp32 reference vectors (cosine >= ${GOLDEN_MIN_COSINE})`, async () => {
    expect(GOLDEN.dimensions).toBe(768);
    const embedder = createOnnxEmbedder({ modelsDir });

    const vectors = await embedder.embed(GOLDEN.items.map((item) => item.text));

    GOLDEN.items.forEach((item, i) => {
      expect(cosine(vectors[i]!, item.vector)).toBeGreaterThanOrEqual(GOLDEN_MIN_COSINE);
    });
  }, 120_000);

  it("scores a paraphrase pair above an unrelated pair", async () => {
    const embedder = createOnnxEmbedder({ modelsDir });
    const [a, b, c] = await embedder.embed([
      "Use pnpm in this repo",
      "This repository uses pnpm as its package manager",
      "Dates in the UI use the ISO 8601 format",
    ]);

    expect(cosine(a!, b!)).toBeGreaterThan(cosine(a!, c!));
  }, 120_000);
});
