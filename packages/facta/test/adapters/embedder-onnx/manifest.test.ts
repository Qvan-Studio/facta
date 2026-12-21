import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BGE_BASE_Q8,
  fingerprintOf,
  modelDir,
  modelFileUrl,
} from "../../../src/adapters/embedder-onnx/manifest.ts";

describe("BGE_BASE_Q8 manifest", () => {
  it("has the pinned fingerprint", () => {
    expect(fingerprintOf(BGE_BASE_Q8)).toBe(
      "bge-base-en-v1.5|cls|q8|768|4d6cd88e18e51a5e020c2c305726d76ada9c03cf",
    );
  });

  it("pins a full 40-char commit id, never a branch name", () => {
    expect(BGE_BASE_Q8.revision).toMatch(/^[0-9a-f]{40}$/);
  });

  it("lists every file with a positive size and a 64-hex sha256", () => {
    expect(BGE_BASE_Q8.files.length).toBeGreaterThan(0);
    for (const file of BGE_BASE_Q8.files) {
      expect(file.bytes).toBeGreaterThan(0);
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(BGE_BASE_Q8.files.map((f) => f.path)).toContain("onnx/model_quantized.onnx");
  });

  it("lays the model out as <modelsDir>/<repo with -- >/<revision>", () => {
    expect(modelDir("/m", BGE_BASE_Q8)).toBe(
      join("/m", "Xenova--bge-base-en-v1.5", BGE_BASE_Q8.revision),
    );
  });

  it("builds the resolve URL at the pinned revision", () => {
    const file = BGE_BASE_Q8.files[0]!;
    expect(modelFileUrl("https://example.test", BGE_BASE_Q8, file)).toBe(
      `https://example.test/Xenova/bge-base-en-v1.5/resolve/${BGE_BASE_Q8.revision}/${file.path}`,
    );
  });
});
