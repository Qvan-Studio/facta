import { describe, expect, it } from "vitest";
import { createFakeEmbedder } from "../../src/adapters/embedder-fake/fake-embedder.ts";
import { createMemoryService } from "../../src/app/index.ts";
import type { Embedder } from "../../src/core/ports/index.ts";
import { CTX, makeDeps, SCOPE } from "./support.ts";

// Model output is untrusted input (CLAUDE.md): a vector of the wrong size or with a non-finite
// value is never stored, on the remember path or the embed queue.
function embedderReturning(make: (good: Float32Array) => Float32Array): Embedder {
  const fake = createFakeEmbedder();
  return {
    fingerprint: fake.fingerprint,
    dimensions: fake.dimensions,
    embed: async (texts) => (await fake.embed(texts)).map(make),
  };
}

const BAD: readonly (readonly [string, (good: Float32Array) => Float32Array])[] = [
  ["a NaN component", (good) => Float32Array.from(good, (x, i) => (i === 0 ? Number.NaN : x))],
  ["an Infinity component", (good) => Float32Array.from(good, (x, i) => (i === 3 ? Infinity : x))],
  ["the wrong length", (good) => good.slice(0, good.length - 1)],
];

describe("embedder output validation", () => {
  it.each(BAD)("remember stores no vector with %s, and warns", async (_name, make) => {
    const deps = makeDeps({ embedder: embedderReturning(make) });
    const service = createMemoryService(deps);
    const result = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
    expect(result.warnings).toEqual(expect.arrayContaining(["dedup_skipped", "vector_deferred"]));
    expect(await deps.store.vectors.backlog(deps.embedder.fingerprint)).toBe(1);
  });

  it.each(BAD)("embedPending rejects a batch with %s and stores none of it", async (_name, make) => {
    const deps = makeDeps({ embedder: embedderReturning(make) });
    const service = createMemoryService(deps);
    await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
    await expect(service.embedPending()).rejects.toThrow(/invalid vector/);
    expect(await deps.store.vectors.backlog(deps.embedder.fingerprint)).toBe(1);
  });
});
