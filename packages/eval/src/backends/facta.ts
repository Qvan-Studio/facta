import type { MemoryScope, RecencyOptions, RrfWeights } from "@qvan-studio/facta/eval";
import type { EvalBackend, EvalSearchQuery } from "../backend.ts";
import { resolveModelsDir } from "../shared/models-dir.ts";
import { createTempStack, type OpenEvalStack } from "../shared/temp-stack.ts";

export interface FactaBackendOptions {
  readonly weights?: RrfWeights;
  readonly recency?: RecencyOptions;
  readonly minVectorSimilarity?: number;
  readonly queryPrefix?: string; // experiments (#19)
}

// Imported on first use, so naming this backend loads neither SQLite nor ONNX.
const openOnnxStack: OpenEvalStack = async (dbPath) => {
  const { createEvalStack } = await import("@qvan-studio/facta/eval");
  return createEvalStack({ dbPath, embedder: { kind: "onnx", modelsDir: resolveModelsDir() } });
};

/** The real stack: the SQLite store and the local embedder behind recall's read path. */
export function createFactaBackend(options: FactaBackendOptions = {}, openStack = openOnnxStack): EvalBackend {
  const temp = createTempStack(openStack);
  const { queryPrefix, ...tuning } = options;

  /** Only a prefix needs its own vector: the prefixed text is embedded, keywords get the question. */
  async function prefixedVector(query: EvalSearchQuery): Promise<{ vector?: Float32Array }> {
    if (queryPrefix === undefined) return {};
    const [vector] = await temp.stack().embed([queryPrefix + query.text]);
    if (vector === undefined) throw new Error("The embedder returned no vector for the prefixed query");
    return { vector };
  }

  return {
    name: "facta-sqlite-onnx",
    bulkLoad: (memories) =>
      temp.load(async (stack) => {
        const ids = await stack.bulkRemember(
          memories.map((m) => ({ text: m.text, scope: m.scope as MemoryScope, createdAt: Date.parse(m.createdAt) })),
        );
        return new Map(memories.map((m, i) => [m.evalId, ids[i]!] as const));
      }),
    async search(query, k) {
      const scopes = query.scopes as readonly MemoryScope[];
      const ranked = await temp.stack().search({
        text: query.text,
        ...(await prefixedVector(query)),
        scopes,
        currentScope: scopes[0] ?? null,
        limit: k,
        now: Date.parse(query.now),
        ...tuning,
      });
      return ranked.map((candidate) => candidate.id);
    },
    close: temp.close,
  };
}
