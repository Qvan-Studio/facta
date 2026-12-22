import type { EvalBackend } from "../backend.ts";
import { createBm25Backend } from "./bm25.ts";

/** Backends the CLI can run by name. Factories import heavy code (SQLite, ONNX) on first use. */
export const BACKENDS: Readonly<Record<string, () => Promise<EvalBackend>>> = {
  bm25: async () => createBm25Backend(),
  "facta-sqlite-onnx": async () => (await import("./facta.ts")).createFactaBackend(),
};
