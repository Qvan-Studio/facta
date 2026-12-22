import type { BenchBackend, BenchEmbedder } from "../types.ts";
import { createHashingEmbedder } from "../embedders/hashing.ts";
import { createBruteForceBackend } from "./brute-force.ts";

/** #18 adds the Facta backend here. */
export const BENCH_BACKENDS: Readonly<Record<string, () => Promise<BenchBackend>>> = {
  "brute-force": async () => createBruteForceBackend(),
};

/** #18 adds the local ONNX embedder here. */
export const BENCH_EMBEDDERS: Readonly<Record<string, () => Promise<BenchEmbedder>>> = {
  hashing: async () => createHashingEmbedder(),
};
