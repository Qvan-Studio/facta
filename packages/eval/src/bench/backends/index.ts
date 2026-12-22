import type { BenchBackend, BenchEmbedder } from "../types.ts";
import { createHashingEmbedder } from "../embedders/hashing.ts";
import { createBruteForceBackend } from "./brute-force.ts";

// Factories import heavy code (SQLite, ONNX) on first use, so the default bench loads none of it.
export const BENCH_BACKENDS: Readonly<Record<string, () => Promise<BenchBackend>>> = {
  "brute-force": async () => createBruteForceBackend(),
  "facta-sqlite": async () => (await import("./facta.ts")).createFactaBenchBackend(),
};

export const BENCH_EMBEDDERS: Readonly<Record<string, () => Promise<BenchEmbedder>>> = {
  hashing: async () => createHashingEmbedder(),
  "onnx-bge-base-q8": async () => (await import("../embedders/onnx.ts")).createOnnxBenchEmbedder(),
};
