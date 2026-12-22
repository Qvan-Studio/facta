import { describe, expect, it, vi } from "vitest";

const loaded = vi.hoisted(() => ({ stack: false }));

// The factory runs on the first import of the real stack (SQLite, and ONNX behind it).
vi.mock("@qvan-studio/facta/eval", () => {
  loaded.stack = true;
  return {};
});

const { BACKENDS } = await import("../src/backends/index.ts");
const { BENCH_BACKENDS, BENCH_EMBEDDERS } = await import("../src/bench/backends/index.ts");

describe("registries", () => {
  it("create the backends without SQLite or ONNX", async () => {
    expect((await BACKENDS["bm25"]!()).name).toBe("bm25");
    expect((await BACKENDS["facta-sqlite-onnx"]!()).name).toBe("facta-sqlite-onnx");
    expect((await BENCH_BACKENDS["brute-force"]!()).name).toBe("brute-force-cosine");
    expect((await BENCH_BACKENDS["facta-sqlite"]!()).name).toBe("facta-sqlite");
    expect((await BENCH_EMBEDDERS["hashing"]!()).dims).toBe(768);
    expect(Object.keys(BENCH_EMBEDDERS)).toEqual(["hashing", "onnx-bge-base-q8"]);
    expect(loaded.stack).toBe(false);
  });
});
