import type { EvalBackend } from "../backend.ts";
import { createBm25Backend } from "./bm25.ts";

/** Backends the CLI can run by name. #18 adds the Facta stack here. */
export const BACKENDS: Readonly<Record<string, () => Promise<EvalBackend>>> = {
  bm25: async () => createBm25Backend(),
};
