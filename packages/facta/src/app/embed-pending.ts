import { z } from "zod";
import type { AppDeps } from "./deps.ts";
import { isValidVector } from "./embed.ts";
import { DEFAULT_EMBED_PENDING, EMBED_BATCH, MAX_EMBED_PENDING } from "./limits.ts";
import { parseInput } from "./validate.ts";

export const EmbedPendingInputSchema = z.strictObject({
  limit: z.int().min(1).max(MAX_EMBED_PENDING).optional(),
});
export type EmbedPendingInput = z.infer<typeof EmbedPendingInputSchema>;

export interface EmbedPendingResult {
  readonly embedded: number;
  readonly skipped: number; // the store refused the vector: the version changed since it was read
  readonly backlog: number;
}

/**
 * Embeds pending versions for the embedder's fingerprint, in batches. Vectors are derived data,
 * written outside transactions after the memories committed. An embedder failure propagates:
 * batches stored before it stay stored and the caller (the embed worker, #20) retries.
 */
export async function embedPending(deps: AppDeps, input: EmbedPendingInput = {}): Promise<EmbedPendingResult> {
  const { limit = DEFAULT_EMBED_PENDING } = parseInput(EmbedPendingInputSchema, input);
  const { fingerprint } = deps.embedder;
  const jobs = await deps.store.vectors.pending(fingerprint, limit);
  let embedded = 0;
  let skipped = 0;
  for (let start = 0; start < jobs.length; start += EMBED_BATCH) {
    const batch = jobs.slice(start, start + EMBED_BATCH);
    const vectors = await deps.embedder.embed(batch.map((job) => job.text));
    if (vectors.length !== batch.length) throw new Error("Embedder returned a different number of vectors than texts");
    // Check the whole batch before storing any of it (model output is untrusted input).
    if (!vectors.every((vector) => isValidVector(vector, deps.embedder.dimensions))) {
      throw new Error("Embedder returned an invalid vector (wrong dimensions or a non-finite value)");
    }
    for (const [i, job] of batch.entries()) {
      const outcome = await deps.store.vectors.set(job.id, fingerprint, vectors[i] as Float32Array);
      if (outcome === "stored") embedded += 1;
      else skipped += 1;
    }
  }
  return { embedded, skipped, backlog: await deps.store.vectors.backlog(fingerprint) };
}
