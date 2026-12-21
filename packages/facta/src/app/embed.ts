import type { MemoryId } from "../core/op/ids.ts";
import type { Embedder, Store } from "../core/ports/index.ts";

/**
 * Model output is untrusted input: a vector is usable only if it has the embedder's dimensions
 * and every component is finite. One stored NaN would make every later similarity in its scope
 * fail the [-1, 1] check.
 */
export function isValidVector(vector: Float32Array | undefined, dimensions: number): vector is Float32Array {
  return vector instanceof Float32Array && vector.length === dimensions && vector.every(Number.isFinite);
}

/**
 * Embeds one text. A rejection, or an invalid vector, gives null: callers report it as a warning
 * (`dedup_skipped`, `vector_deferred`) and the embed queue retries later.
 */
export async function tryEmbedOne(embedder: Embedder, text: string): Promise<Float32Array | null> {
  try {
    const [vector] = await embedder.embed([text]);
    return isValidVector(vector, embedder.dimensions) ? vector : null;
  } catch {
    return null;
  }
}

/** Writes a vector after the memory committed. False (never a throw) means the queue must retry. */
export async function tryStoreVector(
  store: Store,
  id: MemoryId,
  fingerprint: string,
  vector: Float32Array,
): Promise<boolean> {
  try {
    return (await store.vectors.set(id, fingerprint, vector)) === "stored";
  } catch {
    return false;
  }
}
