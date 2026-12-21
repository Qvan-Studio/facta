import type { Embedder } from "../../core/ports/embedder.ts";

const DIMENSIONS = 768;
const FINGERPRINT = "fake-bow|768|v1";
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const TOKEN_SEPARATOR = /[^\p{L}\p{N}]+/u;

/** 32-bit FNV-1a over the UTF-8 bytes of `token`. */
function fnv1a(token: string): number {
  let hash = FNV_OFFSET;
  for (const byte of new TextEncoder().encode(token)) {
    hash = Math.imul(hash ^ byte, FNV_PRIME) >>> 0;
  }
  return hash;
}

function embedOne(text: string): Float32Array {
  const vector = new Float32Array(DIMENSIONS);
  for (const token of text.toLowerCase().split(TOKEN_SEPARATOR)) {
    if (token === "") continue;
    const bucket = fnv1a(token) % DIMENSIONS;
    vector[bucket] = (vector[bucket] ?? 0) + 1;
  }
  const norm = Math.hypot(...vector);
  return norm === 0 ? vector : vector.map((x) => x / norm);
}

/**
 * Deterministic bag-of-words embedder for tests: lowercase, split on non-letter/digit runs,
 * hash each token into one of 768 buckets, count, L2-normalize (an all-zero vector stays zero).
 * No I/O, so two texts that differ only in case or punctuation embed identically.
 */
export function createFakeEmbedder(): Embedder {
  return {
    fingerprint: FINGERPRINT,
    dimensions: DIMENSIONS,
    embed: (texts) => Promise.resolve(texts.map(embedOne)),
  };
}
