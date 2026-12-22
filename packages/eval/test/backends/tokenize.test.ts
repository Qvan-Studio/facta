import { describe, expect, it } from "vitest";
import { tokenize } from "../../src/backends/tokenize.ts";

describe("tokenize", () => {
  it("lowercases and splits on non-letters and non-digits", () => {
    expect(tokenize("Hello, World! pnpm-v9.1")).toEqual(["hello", "world", "pnpm", "v9", "1"]);
  });

  it("normalizes with NFKC and keeps unicode letters", () => {
    expect(tokenize("ＦＵＬＬ Café")).toEqual(["full", "café"]);
  });

  it("returns no empty tokens", () => {
    expect(tokenize("  ... ")).toEqual([]);
  });
});
