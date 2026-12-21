import { describe, expect, it } from "vitest";
import { CTX, OTHER_SCOPE, SCOPE, START_MS, failingEmbedder, touchKinds, useService, type MakeStore } from "./harness.ts";

const TEXT = "Run the linter before every commit";

export function recallContract(makeStore: MakeStore): void {
  describe("recall", () => {
    const open = useService(makeStore);

    it("ranks a current-repo memory above a global one of equal relevance", async () => {
      const { service } = await open();
      const global = await service.remember(CTX, { text: TEXT, scope: "global", source: "agent" });
      const repo = await service.remember(CTX, { text: TEXT, scope: SCOPE, source: "agent" });
      const result = await service.recall(CTX, { query: "linter commit", currentScope: SCOPE });
      expect(result.memories.map((m) => m.id)).toEqual([repo.id, global.id]);
      expect(result.memories[0]).toMatchObject({ scope: SCOPE, kind: "fact", tags: [], text: TEXT, pinned: false });
      expect(result.memories[0]?.score).toBeGreaterThan(result.memories[1]?.score ?? Infinity);
      expect(result.warnings).toEqual([]);
    });

    it("searches the current repo and global by default, or exactly the scopes given", async () => {
      const { service } = await open();
      const other = await service.remember(CTX, { text: TEXT, scope: OTHER_SCOPE, source: "agent" });
      const repo = await service.remember(CTX, { text: TEXT, scope: SCOPE, source: "agent" });
      const byDefault = await service.recall(CTX, { query: "linter commit", currentScope: SCOPE });
      expect(byDefault.memories.map((m) => m.id)).toEqual([repo.id]);
      const explicit = await service.recall(CTX, { query: "linter commit", currentScope: SCOPE, scopes: [OTHER_SCOPE] });
      expect(explicit.memories.map((m) => m.id)).toEqual([other.id]);
    });

    it("returns at most `limit` memories", async () => {
      const { service } = await open();
      for (const word of ["alpha", "beta", "gamma"]) {
        await service.remember(CTX, { text: `${TEXT} ${word}`, scope: SCOPE, source: "agent" });
      }
      const limited = await service.recall(CTX, { query: "linter commit", currentScope: SCOPE, limit: 2 });
      expect(limited.memories).toHaveLength(2);
      const all = await service.recall(CTX, { query: "linter commit", currentScope: SCOPE });
      expect(all.memories).toHaveLength(3);
    });

    it("records device-local usage for each returned memory", async () => {
      const { service, store, clock } = await open();
      const a = await service.remember(CTX, { text: TEXT, scope: SCOPE, source: "agent" });
      const b = await service.remember(CTX, { text: "Unrelated note about databases", scope: SCOPE, source: "agent" });
      clock.advance(1_000);
      await service.recall(CTX, { query: "linter commit", currentScope: SCOPE });
      const usage = await store.usage.usage([a.id, b.id]);
      expect(usage.get(a.id)).toMatchObject({ useCount: 1, lastUsedAt: START_MS + 1_000, lastSurfacedAt: null });
      expect(usage.get(b.id)).toMatchObject({ useCount: 0, lastUsedAt: null });
      await service.recall(CTX, { query: "linter commit", currentScope: SCOPE });
      expect((await store.usage.usage([a.id])).get(a.id)?.useCount).toBe(2);
    });

    it("appends one used Touch the first time this device recalls a chain, and none after", async () => {
      const { service, store } = await open();
      await service.remember(CTX, { text: TEXT, scope: SCOPE, source: "agent" });
      await service.recall(CTX, { query: "linter commit", currentScope: SCOPE });
      expect(await touchKinds(store)).toEqual(["used"]);
      await service.recall(CTX, { query: "linter commit", currentScope: SCOPE });
      expect(await touchKinds(store)).toEqual(["used"]);
    });

    it("names the head in the used Touch when the chain has several versions", async () => {
      const { service, store } = await open();
      const v1 = await service.remember(CTX, { text: TEXT, scope: SCOPE, source: "agent" });
      const v2 = await service.update(CTX, { id: v1.id, text: `${TEXT} please`, source: "agent" });
      const result = await service.recall(CTX, { query: "linter commit", currentScope: SCOPE });
      expect(result.memories.map((m) => m.id)).toEqual([v2.id]);
      const touches = (await store.ops.since({}, 1000)).ops.filter((op) => op.structure.type === "touch/v1");
      expect(touches.map((op) => (op.structure.type === "touch/v1" ? op.structure.chain : null))).toEqual([v2.id]);
      expect(touches[0]?.content).toBeNull();
    });

    it("falls back to keyword results and warns keyword_only when the embedder fails", async () => {
      const { service } = await open({ embedder: failingEmbedder() });
      const stored = await service.remember(CTX, { text: TEXT, scope: SCOPE, source: "agent" });
      const result = await service.recall(CTX, { query: "linter commit", currentScope: SCOPE });
      expect(result.memories.map((m) => m.id)).toEqual([stored.id]);
      expect(result.warnings).toEqual(["keyword_only"]);
    });

    it("returns nothing, writes nothing, for a query that matches no memory", async () => {
      const { service, store } = await open();
      await service.remember(CTX, { text: TEXT, scope: SCOPE, source: "agent" });
      const before = await store.ops.frontier();
      const result = await service.recall(CTX, { query: "zebra", currentScope: SCOPE });
      expect(result.memories).toEqual([]);
      expect(await store.ops.frontier()).toEqual(before);
    });

    it("never returns a forgotten memory", async () => {
      const { service } = await open();
      const stored = await service.remember(CTX, { text: TEXT, scope: SCOPE, source: "agent" });
      await service.forget(CTX, { id: stored.id });
      const result = await service.recall(CTX, { query: "linter commit", currentScope: SCOPE });
      expect(result.memories).toEqual([]);
    });
  });
}
