import type { EvalStack, MemoryScope, RecencyOptions, RrfWeights } from "@qvan-studio/facta/eval";
import type { EvalBackend, EvalMemory, EvalSearchQuery } from "../backend.ts";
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

/**
 * The store rejects content over the product's limit, as `remember` does, and LongMemEval has an
 * evidence turn over it (evidence is never cut at derivation). Such a text is cut here, on a whole
 * character, and reported: it is the one exception to "stores every memory as given".
 */
export async function fitToContentLimit(texts: readonly string[]): Promise<readonly string[]> {
  const { MAX_MEMORY_TEXT_UNITS: max } = await import("@qvan-studio/facta/eval");
  const fitted = texts.map((text) => {
    if (text.length <= max) return text;
    const last = text.charCodeAt(max - 1);
    return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max); // never half a pair
  });
  const count = texts.filter((text) => text.length > max).length;
  if (count > 0) console.warn(`facta-sqlite-onnx: cut ${count} ${count === 1 ? "memory" : "memories"} to ${max} characters`);
  return fitted;
}

/** Stores every memory in the stack and returns evalId -> version id. */
export async function loadMemories(stack: EvalStack, memories: readonly EvalMemory[]): Promise<ReadonlyMap<string, string>> {
  const texts = await fitToContentLimit(memories.map((m) => m.text));
  const ids = await stack.bulkRemember(
    memories.map((m, i) => ({ text: texts[i]!, scope: m.scope as MemoryScope, createdAt: Date.parse(m.createdAt) })),
  );
  return new Map(memories.map((m, i) => [m.evalId, ids[i]!] as const));
}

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

  let fingerprint: string | undefined;

  return {
    name: "facta-sqlite-onnx",
    get fingerprint() {
      return fingerprint;
    },
    bulkLoad: (memories) =>
      temp.load(async (stack) => {
        fingerprint = stack.fingerprint;
        return loadMemories(stack, memories);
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
