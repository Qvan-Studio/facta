/**
 * mulberry32: a small, fast, seeded 32-bit PRNG. Deterministic on every platform (integer math
 * only). Returns floats in [0, 1). Shared by the recall eval (#4) and the latency bench (#5).
 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
