import type { EvalEmbedder } from "@qvan-studio/facta/eval";
import { resolveModelsDir } from "../../shared/models-dir.ts";
import type { BenchEmbedder } from "../types.ts";

/** Default threads (what users get), and warmed up here so loading is not timed. */
const loadLocalEmbedder = async (): Promise<EvalEmbedder> => {
  const { createEvalEmbedder } = await import("@qvan-studio/facta/eval");
  return createEvalEmbedder({ modelsDir: resolveModelsDir() });
};

export async function createOnnxBenchEmbedder(load = loadLocalEmbedder): Promise<BenchEmbedder> {
  const embedder = await load();
  return {
    name: "onnx-bge-base-q8",
    dims: embedder.dimensions,
    embed: (texts) => embedder.embed(texts),
    close: () => embedder.close(),
  };
}
