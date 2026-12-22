import type { EvalBackend, EvalMemory, EvalSearchQuery } from "../backend.ts";
import { tokenize } from "./tokenize.ts";

export interface Bm25Options {
  k1?: number;
  b?: number;
}

const DEFAULT_K1 = 1.2;
const DEFAULT_B = 0.75;

interface Index {
  readonly scopes: readonly string[];
  readonly lengths: readonly number[];
  readonly averageLength: number;
  readonly postings: ReadonlyMap<string, ReadonlyArray<readonly [number, number]>>;
}

function buildIndex(memories: readonly EvalMemory[]): Index {
  const postings = new Map<string, Array<[number, number]>>();
  const lengths: number[] = [];
  memories.forEach((memory, docIndex) => {
    const tokens = tokenize(memory.text);
    lengths.push(tokens.length);
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    for (const [term, tf] of counts) {
      const list = postings.get(term);
      if (list === undefined) postings.set(term, [[docIndex, tf]]);
      else list.push([docIndex, tf]);
    }
  });
  const total = lengths.reduce((sum, n) => sum + n, 0);
  return {
    scopes: memories.map((m) => m.scope),
    lengths,
    averageLength: lengths.length === 0 ? 0 : total / lengths.length,
    postings,
  };
}

function rank(index: Index, query: EvalSearchQuery, k: number, k1: number, b: number): string[] {
  const docCount = index.lengths.length;
  const scores = new Float64Array(docCount);
  for (const term of new Set(tokenize(query.text))) {
    const list = index.postings.get(term);
    if (list === undefined) continue;
    const idf = Math.log(1 + (docCount - list.length + 0.5) / (list.length + 0.5));
    for (const [docIndex, tf] of list) {
      const norm = 1 - b + b * ((index.lengths[docIndex] as number) / index.averageLength);
      scores[docIndex] = (scores[docIndex] as number) + (idf * (tf * (k1 + 1))) / (tf + k1 * norm);
    }
  }
  const allowed = new Set(query.scopes);
  const hits: number[] = [];
  scores.forEach((score, docIndex) => {
    if (score > 0 && allowed.has(index.scopes[docIndex] as string)) hits.push(docIndex);
  });
  // Array order is the backend id order, so a stable sort on score keeps ties ascending by id.
  hits.sort((x, y) => (scores[y] as number) - (scores[x] as number) || x - y);
  return hits.slice(0, k).map((docIndex) => `m${docIndex}`);
}

/** In-memory Okapi BM25 reference backend. Backend ids are `m<index>`, not the evalId. */
export function createBm25Backend(options: Bm25Options = {}): EvalBackend {
  const k1 = options.k1 ?? DEFAULT_K1;
  const b = options.b ?? DEFAULT_B;
  let index: Index | null = null;
  return {
    name: "bm25",
    async bulkLoad(memories) {
      index = buildIndex(memories);
      return new Map(memories.map((memory, i) => [memory.evalId, `m${i}`] as const));
    },
    async search(query, k) {
      if (index === null) throw new Error("bm25: search called before bulkLoad");
      return rank(index, query, k, k1, b);
    },
    async close() {
      index = null;
    },
  };
}
