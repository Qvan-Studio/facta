/*
 * The only file that imports @huggingface/transformers (enforced by dependency-cruiser rule
 * `onnx-runtime-only-in-pipeline`). The import is dynamic, so starting the daemon does not load
 * onnxruntime; only the first embed does.
 */
import type { FeatureExtractor } from "./pipeline-types.ts";

export async function loadTransformersPipeline(
  dir: string,
  o: { dtype: "q8"; threads: number },
): Promise<FeatureExtractor> {
  const { env, pipeline } = await import("@huggingface/transformers");
  // `env` is module-global; set it here, before the first pipeline() call.
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.useFSCache = false;
  env.useBrowserCache = false;
  // `dir` is absolute, so transformers.js reads it as a directory, not as a Hub model id.
  const extractor = await pipeline("feature-extraction", dir, {
    dtype: o.dtype,
    device: "cpu",
    local_files_only: true,
    session_options: { intraOpNumThreads: o.threads },
  });
  return async (texts, options) => {
    const tensor = await extractor(texts, options);
    return { dims: tensor.dims, data: tensor.data as Float32Array };
  };
}
