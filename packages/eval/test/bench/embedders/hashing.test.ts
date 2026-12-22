import { describe, expect, it } from "vitest";
import { createHashingEmbedder } from "../../../src/bench/embedders/hashing.ts";

describe("hashing embedder", () => {
  it("returns 768-dim unit vectors by default", async () => {
    const e = createHashingEmbedder();
    expect(e.name).toBe("hashing-bow-768");
    expect(e.dims).toBe(768);
    const [v] = await e.embed(["kalo miren dux kalo"]);
    expect(v).toHaveLength(768);
    const norm = Math.sqrt((v as Float32Array).reduce((s, x) => s + x * x, 0));
    expect(Math.abs(norm - 1)).toBeLessThan(1e-5);
  });

  it("is deterministic and case-insensitive", async () => {
    const e = createHashingEmbedder(64);
    const [a, b, c] = await e.embed(["Kalo, miren", "kalo miren", "pel tor"]);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it("gives a zero vector, not NaN, for empty text", async () => {
    const [v] = await createHashingEmbedder(32).embed(["  ,, "]);
    expect([...(v as Float32Array)].every((x) => x === 0)).toBe(true);
  });
});
