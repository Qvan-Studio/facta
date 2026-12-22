import type { BenchBackend, BenchMemory, BenchQuery } from "../types.ts";

interface Hit {
  readonly row: number;
  readonly score: number;
}

/**
 * Exact brute-force cosine scan (vectors are unit-norm, so dot = cosine). No keyword part and no
 * boosts: this is a harness check and a lower bound for the vector scan, not the Facta ranking.
 */
export function createBruteForceBackend(): BenchBackend {
  let ids: string[] = [];
  let scopes: string[] = [];
  let dims = 0;
  let matrix = new Float32Array(0);

  const better = (a: Hit, b: Hit) =>
    a.score > b.score || (a.score === b.score && (ids[a.row] as string) < (ids[b.row] as string));

  function score(row: number, query: Float32Array): number {
    const base = row * dims;
    let dot = 0;
    for (let d = 0; d < dims; d++) dot += (matrix[base + d] as number) * (query[d] as number);
    return dot;
  }

  function insertTopK(top: Hit[], hit: Hit, k: number): void {
    if (top.length === k && !better(hit, top[k - 1] as Hit)) return;
    let at = top.length;
    while (at > 0 && better(hit, top[at - 1] as Hit)) at--;
    top.splice(at, 0, hit);
    if (top.length > k) top.pop();
  }

  return {
    name: "brute-force-cosine",
    async load(corpus: readonly BenchMemory[]) {
      dims = corpus[0]?.vector.length ?? 0;
      ids = corpus.map((m) => m.id);
      scopes = corpus.map((m) => m.scope);
      matrix = new Float32Array(corpus.length * dims);
      corpus.forEach((m, row) => matrix.set(m.vector, row * dims));
    },
    async searchAndRank(query: BenchQuery, k: number) {
      const allowed = new Set(query.scopes);
      const top: Hit[] = [];
      for (let row = 0; row < ids.length; row++) {
        if (!allowed.has(scopes[row] as string)) continue;
        insertTopK(top, { row, score: score(row, query.vector) }, k);
      }
      return top.map((h) => ids[h.row] as string);
    },
    async close() {
      ids = [];
      scopes = [];
      matrix = new Float32Array(0);
    },
  };
}
