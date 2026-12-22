/*
 * INTERNAL AND UNSTABLE: the composition root of the recall eval and the latency bench, published
 * as `@qvan-studio/facta/eval`. Its loader skips dedup and redaction, and anything here may change
 * in any release. The daemon and CLI never import it (dependency-cruiser enforces this).
 */
import { createOnnxEmbedder, ensureModel, fingerprintOf, BGE_BASE_Q8 } from "../adapters/embedder-onnx/index.ts";
import { createSqliteStore } from "../adapters/sqlite/index.ts";
import type { AppDeps } from "../app/deps.ts";
import { collectCandidates, searchRanked, type SearchFlags, type SearchRankedInput } from "../app/search-ranked.ts";
import type { MemoryId } from "../core/op/ids.ts";
import type { MemoryScope } from "../core/op/types.ts";
import type { Embedder, Store } from "../core/ports/index.ts";
import type { VectorHit } from "../core/ports/store.ts";
import type { Candidate, RankedCandidate } from "../core/ranking/index.ts";
import { bulkRemember, type EvalMemoryInput, type VectorSource } from "./bulk-remember.ts";
import { createEvalClock } from "./clock.ts";

const ONNX_DIMENSIONS = 768;
const DEVICE = { deviceId: "A".repeat(43), syncGroupId: "A".repeat(22) } as const; // made up

export type { EvalMemoryInput } from "./bulk-remember.ts";
export type { SearchRankedInput } from "../app/search-ranked.ts";
export type { MemoryId } from "../core/op/ids.ts";
export type { MemoryScope } from "../core/op/types.ts";
export { MAX_MEMORY_TEXT_UNITS } from "../app/limits.ts";

export interface EvalEmbedderOptions {
  readonly modelsDir: string;
  readonly threads?: number; // default: what users get
}

export interface EvalEmbedder extends Embedder {
  close(): Promise<void>;
}

/** The local model, downloaded if missing and already loaded, so loading is never timed. */
export async function createEvalEmbedder({ modelsDir, threads }: EvalEmbedderOptions): Promise<EvalEmbedder> {
  await ensureModel(modelsDir);
  const embedder = createOnnxEmbedder({ modelsDir, ...(threads === undefined ? {} : { threads }) });
  await embedder.warmUp();
  return {
    fingerprint: embedder.fingerprint,
    dimensions: embedder.dimensions,
    embed: (texts) => embedder.embed(texts),
    // A no-op: the ONNX embedder has no dispose, so the model is freed when the process exits.
    close: async () => {},
  };
}

export interface EvalStackOptions {
  readonly dbPath: string; // a fresh file in a temp dir
  readonly embedder:
    | ({ readonly kind: "onnx" } & EvalEmbedderOptions)
    | { readonly kind: "given"; readonly fingerprint: string; readonly dimensions: number }; // bench: caller supplies vectors
}

export interface EvalStack {
  readonly fingerprint: string;
  /** Eval-only bulk loader, see bulk-remember.ts. Returns version ids in input order. */
  bulkRemember(items: readonly EvalMemoryInput[]): Promise<readonly MemoryId[]>;
  /** `search` and `candidates` throw rather than return a degraded result: see assertFull. */
  search(input: SearchRankedInput): Promise<readonly RankedCandidate[]>;
  candidates(input: Pick<SearchRankedInput, "text" | "vector" | "scopes">): Promise<readonly Candidate[]>;
  nearest(vector: Float32Array, scopes: readonly MemoryScope[], k: number): Promise<readonly VectorHit[]>;
  embed(texts: readonly string[]): Promise<Float32Array[]>; // throws with kind 'given'
  close(): Promise<void>;
}

/** A degraded search must never be scored: it would report another system's numbers. */
function assertFull(flags: SearchFlags, vector: Float32Array | null | undefined): void {
  if (flags.keywordOnly && vector !== null) {
    throw new Error("The search ran keyword only: the query could not be embedded");
  }
  if (flags.usageUnreadable) throw new Error("The search could not read usage, so its ranking is not valid");
}

function stackOn(store: Store, embedder: Embedder, source: VectorSource): EvalStack {
  const deps: AppDeps = { store, embedder, clock: createEvalClock(), device: DEVICE };
  const { fingerprint } = embedder;
  return {
    fingerprint,
    bulkRemember: (items) => bulkRemember(deps, source, items),
    async search(input) {
      const result = await searchRanked(deps, input);
      assertFull(result, input.vector);
      return result.ranked;
    },
    async candidates(input) {
      const result = await collectCandidates(deps, input);
      assertFull(result, input.vector);
      return result.candidates;
    },
    nearest: (vector, scopes, k) => store.memories.nearest({ vector, fingerprint }, scopes, k),
    embed: (texts) => embedder.embed(texts),
    close: () => store.close(),
  };
}

/** Stands in for the model when the caller supplies every vector. */
function givenEmbedder(fingerprint: string, dimensions: number): Embedder {
  const embed = () => Promise.reject(new Error("Cannot embed with embedder kind 'given'"));
  return { fingerprint, dimensions, embed };
}

export async function createEvalStack({ dbPath, embedder }: EvalStackOptions): Promise<EvalStack> {
  const vectorIndex =
    embedder.kind === "given"
      ? { fingerprint: embedder.fingerprint, dimensions: embedder.dimensions }
      : { fingerprint: fingerprintOf(BGE_BASE_Q8), dimensions: ONNX_DIMENSIONS };
  const store = await createSqliteStore({ path: dbPath, vectorIndex });
  try {
    const opened =
      embedder.kind === "given"
        ? givenEmbedder(embedder.fingerprint, embedder.dimensions)
        : await createEvalEmbedder(embedder);
    return stackOn(store, opened, embedder.kind);
  } catch (error) {
    await store.close();
    throw error;
  }
}

// Re-exports for the eval package (pure, from core/ranking).
export {
  rankCandidates,
  selectPromptRecall,
  DEFAULT_RRF_WEIGHTS,
  DEFAULT_RECENCY,
  MIN_VECTOR_SIMILARITY,
  PROMPT_MIN_SIMILARITY,
  PROMPT_MARGIN,
  PROMPT_MAX_RESULTS,
  DEDUP_SIMILARITY,
  RELATED_SIMILARITY,
} from "../core/ranking/index.ts";
export type { Candidate, RankedCandidate, RrfWeights, RecencyOptions } from "../core/ranking/index.ts";
export type { VectorHit } from "../core/ports/store.ts";
