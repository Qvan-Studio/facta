import { describe, expect, it } from "vitest";
import { createFakeEmbedder } from "../../../src/adapters/embedder-fake/fake-embedder.ts";
import { createMemoryService } from "../../../src/app/index.ts";
import { CTX, failingEmbedder, SCOPE, useService, type MakeStore } from "./harness.ts";

export function vectorsContract(makeStore: MakeStore): void {
  describe("vectors", () => {
    const open = useService(makeStore);

    it("stores the vector after commit, so the backlog is 0", async () => {
      const { service, store, embedder } = await open();
      await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      expect(await store.vectors.backlog(embedder.fingerprint)).toBe(0);
    });

    it("stores the memory without dedup when the embedder fails, and embedPending catches up", async () => {
      const { service, store, deps } = await open({ embedder: failingEmbedder() });
      const first = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      expect(first.warnings).toEqual(expect.arrayContaining(["dedup_skipped", "vector_deferred"]));
      const dup = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      expect(dup.action).toBe("created");
      const fingerprint = deps.embedder.fingerprint;
      expect(await store.vectors.backlog(fingerprint)).toBe(2);

      const working = createMemoryService({ ...deps, embedder: createFakeEmbedder() });
      expect(await working.embedPending()).toEqual({ embedded: 2, skipped: 0, backlog: 0 });
      expect(await store.vectors.backlog(fingerprint)).toBe(0);
    });

    it("embedPending honours limit and batches past EMBED_BATCH", async () => {
      const { service, store, deps } = await open({ embedder: failingEmbedder() });
      for (let i = 0; i < 40; i += 1) {
        await service.remember(CTX, { text: `distinct note number${i} zq${i}`, scope: SCOPE, source: "agent" });
      }
      const working = createMemoryService({ ...deps, embedder: createFakeEmbedder() });
      expect(await working.embedPending({ limit: 25 })).toEqual({ embedded: 25, skipped: 0, backlog: 15 });
      expect(await working.embedPending()).toEqual({ embedded: 15, skipped: 0, backlog: 0 });
      expect(await store.vectors.backlog(deps.embedder.fingerprint)).toBe(0);
    });

    it("lets a later remember dedup against a vector embedPending stored", async () => {
      const { service, deps } = await open({ embedder: failingEmbedder() });
      const first = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      const working = createMemoryService({ ...deps, embedder: createFakeEmbedder() });
      await working.embedPending();
      const again = await working.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      expect(again).toMatchObject({ action: "revised", revisedId: first.id });
    });

    it("propagates an embedder failure from embedPending", async () => {
      const { service } = await open({ embedder: failingEmbedder() });
      await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      await expect(service.embedPending()).rejects.toThrow("model unavailable");
    });
  });
}
