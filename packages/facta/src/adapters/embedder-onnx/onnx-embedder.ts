import { availableParallelism } from "node:os";
import type { Embedder } from "../../core/ports/embedder.ts";
import { npxCommand } from "../../home/npx-command.ts";
import { BGE_BASE_Q8, fingerprintOf, modelDir, type ModelManifest } from "./manifest.ts";
import { checkModelFiles } from "./model-files.ts";
import type { FeatureExtractor, LoadPipeline } from "./pipeline-types.ts";

export type { FeatureExtractor, LoadPipeline } from "./pipeline-types.ts";

const DIMENSIONS = 768;
const DEFAULT_BATCH_SIZE = 16;
const MODEL_DOWNLOAD_SIZE = "about 110 MB";

export interface OnnxEmbedderOptions {
  readonly modelsDir: string;
  readonly manifest?: ModelManifest;
  readonly batchSize?: number;
  readonly threads?: number;
  /** Test seam: replaces the transformers.js loader so unit tests never touch onnxruntime. */
  readonly loadPipeline?: LoadPipeline;
}

export interface OnnxEmbedder extends Embedder {
  readonly fingerprint: string;
  readonly dimensions: 768;
  embed(texts: readonly string[]): Promise<Float32Array[]>;
  /** Optional eager load (bench, init self-test). */
  warmUp(): Promise<void>;
}

export class ModelMissingError extends Error {
  readonly modelDir: string;
  constructor(dir: string) {
    super(
      `The embedding model is not installed or is incomplete in ${dir}. Run \`${npxCommand("init")}\` to download it (${MODEL_DOWNLOAD_SIZE}).`,
    );
    this.name = "ModelMissingError";
    this.modelDir = dir;
  }
}

function checkBatch(
  out: { readonly dims: readonly number[]; readonly data: Float32Array },
  batchLength: number,
): void {
  const [rows, cols] = out.dims;
  if (out.dims.length !== 2 || rows !== batchLength || cols !== DIMENSIONS || out.data.length !== batchLength * DIMENSIONS) {
    throw new Error(
      `The embedding model returned dims [${out.dims.join(", ")}], expected [${batchLength}, ${DIMENSIONS}].`,
    );
  }
  for (const value of out.data) {
    if (!Number.isFinite(value)) throw new Error("The embedding model returned a value that is not finite.");
  }
}

function splitRows(data: Float32Array, count: number): Float32Array[] {
  // slice, not subarray: each vector owns its own 3,072-byte buffer.
  return Array.from({ length: count }, (_, i) => data.slice(i * DIMENSIONS, (i + 1) * DIMENSIONS));
}

function positiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer, got ${value}.`);
  return value;
}

/** Synchronous and side-effect free: the model loads on the first `embed` or `warmUp`. */
export function createOnnxEmbedder(opts: OnnxEmbedderOptions): OnnxEmbedder {
  const manifest = opts.manifest ?? BGE_BASE_Q8;
  const batchSize = positiveInteger("batchSize", opts.batchSize ?? DEFAULT_BATCH_SIZE);
  const threads = positiveInteger("threads", opts.threads ?? Math.max(1, Math.floor(availableParallelism() / 2)));
  // Imported on first use, so a unit test with an injected loader never reaches transformers.js.
  const loadPipeline: LoadPipeline =
    opts.loadPipeline ?? (async (d, o) => (await import("./transformers-pipeline.ts")).loadTransformersPipeline(d, o));
  const dir = modelDir(opts.modelsDir, manifest);

  let loading: Promise<FeatureExtractor> | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  async function load(): Promise<FeatureExtractor> {
    if ((await checkModelFiles(opts.modelsDir, manifest)) === "missing") throw new ModelMissingError(dir);
    return loadPipeline(dir, { dtype: manifest.dtype, threads });
  }

  function getExtractor(): Promise<FeatureExtractor> {
    if (loading === undefined) {
      const attempt = load();
      // A failed load is not memoized, so a call after `facta init` can succeed.
      attempt.catch(() => {
        if (loading === attempt) loading = undefined;
      });
      loading = attempt;
    }
    return loading;
  }

  async function embedAll(texts: readonly string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const extract = await getExtractor();
    const vectors: Float32Array[] = [];
    for (let start = 0; start < texts.length; start += batchSize) {
      const batch = texts.slice(start, start + batchSize);
      const out = await extract([...batch], { pooling: manifest.pooling, normalize: true });
      checkBatch(out, batch.length);
      vectors.push(...splitRows(out.data, batch.length));
    }
    return vectors;
  }

  // FIFO: each call starts after the previous one settled, whether it succeeded or not.
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  }

  return {
    fingerprint: fingerprintOf(manifest),
    dimensions: DIMENSIONS,
    embed: (texts) => enqueue(() => embedAll(texts)),
    warmUp: () => enqueue(async () => void (await getExtractor())),
  };
}
