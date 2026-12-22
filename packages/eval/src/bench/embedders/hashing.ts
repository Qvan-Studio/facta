import type { BenchEmbedder } from "../types.ts";

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const encoder = new TextEncoder();

function fnv1a(token: string): number {
  let hash = FNV_OFFSET;
  for (const byte of encoder.encode(token)) {
    hash = Math.imul(hash ^ byte, FNV_PRIME) >>> 0;
  }
  return hash;
}

function embedOne(text: string, dims: number): Float32Array {
  const acc = new Float64Array(dims);
  for (const token of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (token === "") continue;
    const hash = fnv1a(token);
    const bucket = hash % dims;
    acc[bucket] = (acc[bucket] as number) + ((hash >>> 31) === 1 ? -1 : 1);
  }
  let sumSquares = 0;
  for (let i = 0; i < dims; i++) sumSquares += (acc[i] as number) * (acc[i] as number);
  const norm = Math.sqrt(sumSquares);
  const out = new Float32Array(dims);
  if (norm === 0) return out; // an all-zero vector stays zero, never NaN
  for (let i = 0; i < dims; i++) out[i] = (acc[i] as number) / norm;
  return out;
}

/**
 * Hashing bag-of-words embedder. It measures harness overhead only: it is not a semantic model.
 * The real embedder (bge-base) comes from #17.
 */
export function createHashingEmbedder(dims = 768): BenchEmbedder {
  return {
    name: `hashing-bow-${dims}`,
    dims,
    embed: async (texts) => texts.map((t) => embedOne(t, dims)),
    close: async () => {},
  };
}
