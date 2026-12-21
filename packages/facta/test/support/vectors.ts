/** 768 dimensions, like the SQLite adapter's fixed vector table. */
export const TEST_DIMENSIONS = 768;
export const TEST_FINGERPRINT = "test-model/cls/f32";
export const OTHER_FINGERPRINT = "other-model/cls/f32";

/** An L2-normalized vector with the given non-zero components, e.g. `unitVector({ 0: 1 })`. */
export function unitVector(components: Readonly<Record<number, number>>): Float32Array {
  const vector = new Float32Array(TEST_DIMENSIONS);
  for (const [index, value] of Object.entries(components)) vector[Number(index)] = value;
  const norm = Math.hypot(...vector);
  if (norm === 0) throw new Error("unitVector: all components are zero");
  return vector.map((x) => x / norm);
}

const TOKEN = /[\p{L}\p{N}]+/gu;

/** FNV-1a, 32 bits: a stable, dependency-free string hash for the bag-of-words buckets. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash;
}

/**
 * A deterministic embedding for tests: each lowercased word adds 1 to bucket `hash(word) % dims`,
 * then the vector is L2-normalized. Texts that share words are close; no text gives the zero vector.
 */
export function bagOfWordsVector(text: string, dimensions: number): Float32Array {
  const vector = new Float32Array(dimensions);
  for (const word of text.toLowerCase().match(TOKEN) ?? []) {
    const bucket = fnv1a(word) % dimensions;
    vector[bucket] = (vector[bucket] ?? 0) + 1;
  }
  const norm = Math.hypot(...vector);
  if (norm === 0) vector[0] = 1;
  return norm === 0 ? vector : vector.map((x) => x / norm);
}
