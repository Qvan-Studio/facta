import { describe, expect, it } from "vitest";
import { createFakeEmbedder } from "../../../src/adapters/embedder-fake/fake-embedder.ts";

function cosine(a: Float32Array, b: Float32Array): number {
  return a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0);
}

describe("createFakeEmbedder", () => {
  const embedder = createFakeEmbedder();

  it("reports a fixed fingerprint and 768 dimensions", () => {
    expect(embedder.fingerprint).toBe("fake-bow|768|v1");
    expect(embedder.dimensions).toBe(768);
  });

  it("returns one vector per input, in order", async () => {
    const [a, b] = await embedder.embed(["alpha beta", "gamma"]);
    expect(a).toHaveLength(768);
    expect(b).toHaveLength(768);
    expect(cosine(a as Float32Array, b as Float32Array)).toBeLessThan(0.5);
  });

  it("is deterministic across calls and instances", async () => {
    const [first] = await embedder.embed(["Use pnpm in this repo"]);
    const [second] = await createFakeEmbedder().embed(["Use pnpm in this repo"]);
    expect(Array.from(first as Float32Array)).toEqual(Array.from(second as Float32Array));
  });

  it("L2-normalizes non-empty text", async () => {
    const [vector] = await embedder.embed(["use pnpm in this repo today"]);
    expect(Math.hypot(...(vector as Float32Array))).toBeCloseTo(1, 5);
  });

  it("keeps an all-zero vector for text with no tokens", async () => {
    const [vector] = await embedder.embed(["  ... !!  "]);
    expect((vector as Float32Array).every((x) => x === 0)).toBe(true);
  });

  it("gives case and punctuation variants similarity 1", async () => {
    const [a, b] = await embedder.embed(["Use pnpm in this repo", "use pnpm in this repo!"]);
    expect(cosine(a as Float32Array, b as Float32Array)).toBeCloseTo(1, 5);
  });

  it("gives one changed word out of five similarity 0.8 (related, not duplicate)", async () => {
    const [a, b] = await embedder.embed(["Use pnpm in this repo", "Use pnpm in this repository"]);
    expect(cosine(a as Float32Array, b as Float32Array)).toBeCloseTo(0.8, 5);
  });

  it("splits on Unicode letters and digits only", async () => {
    const [a, b] = await embedder.embed(["café 42", "CAFÉ, 42."]);
    expect(cosine(a as Float32Array, b as Float32Array)).toBeCloseTo(1, 5);
  });
});
