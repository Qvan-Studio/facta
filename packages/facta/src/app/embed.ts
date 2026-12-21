import type { MemoryId } from "../core/op/ids.ts";
import type { Embedder, Store } from "../core/ports/index.ts";

/**
 * Embeds one text. A rejection, or a vector of the wrong size, gives null: callers report it as
 * a warning (`dedup_skipped`, `vector_deferred`) and the embed queue retries later.
 */
export async function tryEmbedOne(embedder: Embedder, text: string): Promise<Float32Array | null> {
  try {
    const [vector] = await embedder.embed([text]);
    return vector !== undefined && vector.length === embedder.dimensions ? vector : null;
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
