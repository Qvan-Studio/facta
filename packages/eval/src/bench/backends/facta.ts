import type { MemoryScope } from "@qvan-studio/facta/eval";
import { createTempStack, type OpenEvalStack } from "../../shared/temp-stack.ts";
import type { BenchBackend } from "../types.ts";

const EMBEDDER = { kind: "given", fingerprint: "bench-synthetic|768", dimensions: 768 } as const;

const openGivenStack: OpenEvalStack = async (dbPath) => {
  const { createEvalStack } = await import("@qvan-studio/facta/eval");
  return createEvalStack({ dbPath, embedder: EMBEDDER });
};

/** Hybrid search and ranking on the SQLite store, with the corpus' own vectors: no model. */
export function createFactaBenchBackend(openStack = openGivenStack): BenchBackend {
  const temp = createTempStack(openStack);
  let corpusIds: ReadonlyMap<string, string> = new Map(); // version id -> corpus id
  return {
    name: "facta-sqlite",
    load: (corpus) =>
      temp.load(async (stack) => {
        const ids = await stack.bulkRemember(
          corpus.map((m) => ({
            text: m.text,
            scope: m.scope as MemoryScope,
            createdAt: Date.parse(m.createdAt),
            pinned: m.pinned,
            vector: m.vector,
          })),
        );
        corpusIds = new Map(ids.map((id, i) => [id, corpus[i]!.id] as const));
      }),
    async searchAndRank(query, k) {
      const scopes = query.scopes as readonly MemoryScope[];
      const ranked = await temp.stack().search({
        text: query.text,
        vector: query.vector,
        scopes,
        currentScope: scopes[0] ?? null,
        limit: k,
        now: Date.parse(query.now),
      });
      // An id the load did not return stays as it is, so the harness rejects it.
      return ranked.map((candidate) => corpusIds.get(candidate.id) ?? candidate.id);
    },
    close: temp.close,
  };
}
