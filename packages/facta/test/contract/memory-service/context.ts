import { describe, expect, it } from "vitest";
import { DAY_MS } from "../../../src/core/keeper.ts";
import { CTX, OTHER_SCOPE, SCOPE, START_MS, touchKinds, useService, type MakeStore } from "./harness.ts";

export function contextContract(makeStore: MakeStore): void {
  describe("context", () => {
    const open = useService(makeStore);

    it("lists a pinned memory first and reports included ids in text order", async () => {
      const { service } = await open();
      const plain = await service.remember(CTX, { text: "Prefer small commits", scope: SCOPE, source: "agent" });
      const pinned = await service.remember(CTX, { text: "Never force push to main", scope: SCOPE, source: "agent" });
      await service.pin(CTX, { id: pinned.id, value: true });
      const result = await service.context(CTX, { currentScope: SCOPE });
      expect(result.includedIds).toEqual([pinned.id, plain.id]);
      expect(result.text.indexOf("Never force push")).toBeLessThan(result.text.indexOf("Prefer small commits"));
      expect(result.text).toContain("[pinned] Never force push to main");
      expect(result.warnings).toEqual([]);
    });

    it("includes the current repo and global memories, not other repos", async () => {
      const { service } = await open();
      const repo = await service.remember(CTX, { text: "Repo note", scope: SCOPE, source: "agent" });
      const global = await service.remember(CTX, { text: "Global note", scope: "global", source: "agent" });
      await service.remember(CTX, { text: "Other repo note", scope: OTHER_SCOPE, source: "agent" });
      const result = await service.context(CTX, { currentScope: SCOPE });
      expect([...result.includedIds].sort()).toEqual([repo.id, global.id].sort());
      const outsideRepo = await service.context(CTX, { currentScope: null });
      expect(outsideRepo.includedIds).toEqual([global.id]);
    });

    it("returns empty text and writes nothing when there are no memories", async () => {
      const { service, store } = await open();
      expect(await service.context(CTX, { currentScope: SCOPE })).toEqual({ text: "", includedIds: [], warnings: [] });
      expect((await store.ops.since({}, 1000)).ops).toEqual([]);
    });

    it("marks memories surfaced without touching recency or use count", async () => {
      const { service, store, clock } = await open();
      const stored = await service.remember(CTX, { text: "Prefer small commits", scope: SCOPE, source: "agent" });
      clock.advance(5_000);
      await service.context(CTX, { currentScope: SCOPE });
      const usage = (await store.usage.usage([stored.id])).get(stored.id);
      expect(usage).toMatchObject({ useCount: 0, lastUsedAt: null, lastSurfacedAt: START_MS + 5_000 });
    });

    it("appends a surfaced Touch at most once per chain every 30 days", async () => {
      const { service, store, clock } = await open();
      await service.remember(CTX, { text: "Prefer small commits", scope: SCOPE, source: "agent" });
      await service.context(CTX, { currentScope: SCOPE });
      expect(await touchKinds(store)).toEqual(["surfaced"]);
      clock.advance(DAY_MS);
      await service.context(CTX, { currentScope: SCOPE });
      expect(await touchKinds(store)).toEqual(["surfaced"]);
      clock.advance(30 * DAY_MS);
      await service.context(CTX, { currentScope: SCOPE });
      expect(await touchKinds(store)).toEqual(["surfaced", "surfaced"]);
    });

    it("counts the 30 days from the last Touch, not from the last display", async () => {
      const { service, store, clock } = await open();
      await service.remember(CTX, { text: "Prefer small commits", scope: SCOPE, source: "agent" });
      await service.context(CTX, { currentScope: SCOPE }); // day 0: Touch
      clock.advance(20 * DAY_MS);
      await service.context(CTX, { currentScope: SCOPE }); // day 20: displayed, no Touch
      expect(await touchKinds(store)).toEqual(["surfaced"]);
      clock.advance(20 * DAY_MS);
      await service.context(CTX, { currentScope: SCOPE }); // day 40: 40 days since the Touch
      expect(await touchKinds(store)).toEqual(["surfaced", "surfaced"]);
    });
  });
}
