import { describe, expect, it } from "vitest";
import { DAY_MS } from "../../../src/core/keeper.ts";
import { groupSetting, remember, resetOpBuilders, revise, testDeviceId } from "../../support/ops.ts";
import { apply } from "../harness.ts";
import { CTX, SCOPE, START_MS, opsOfType, useService, type MakeStore } from "./harness.ts";

const DEV_B = testDeviceId("dev-b");

export function trimContract(makeStore: MakeStore): void {
  describe("trim", () => {
    const open = useService(makeStore);

    it("trims nothing while no history setting exists", async () => {
      const { service, store, clock } = await open();
      const v1 = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "manual" });
      await service.update(CTX, { id: v1.id, text: "Use bun in this repo", source: "manual" });
      clock.advance(91 * DAY_MS);
      expect(await service.prune(CTX)).toEqual({ expired: [], trimmed: [], more: false });
      expect((await store.memories.get(v1.id))?.content?.text).toBe("Use pnpm in this repo");
      expect(await opsOfType(store, "trim/v1")).toEqual([]);
    });

    it("trims old non-head versions once the group's history setting is trim, never the head", async () => {
      const { service, store, clock } = await open();
      const v1 = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "manual" });
      const v2 = await service.update(CTX, { id: v1.id, text: "Use bun in this repo", source: "manual" });
      await apply(store, groupSetting("trim", { at: START_MS + 1, device: DEV_B }));
      clock.advance(91 * DAY_MS);
      expect(await service.prune(CTX)).toEqual({ expired: [], trimmed: [v1.id], more: false });
      expect(await store.memories.get(v1.id)).toMatchObject({ content: null });
      expect((await store.memories.get(v1.id))?.trimmedBy).not.toBeNull();
      expect(await store.memories.get(v2.id)).toMatchObject({ trimmedBy: null, content: { text: "Use bun in this repo" } });
      expect((await store.ops.header(v1.id))?.contentDropped).toBe(true);
      // Already trimmed: a second run finds nothing to do.
      expect(await service.prune(CTX)).toEqual({ expired: [], trimmed: [], more: false });
      expect(await opsOfType(store, "trim/v1")).toHaveLength(1);
    });

    it("leaves versions younger than 90 days alone", async () => {
      const { service, store, clock } = await open();
      const v1 = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "manual" });
      await service.update(CTX, { id: v1.id, text: "Use bun in this repo", source: "manual" });
      await apply(store, groupSetting("trim", { at: START_MS + 1, device: DEV_B }));
      clock.advance(90 * DAY_MS);
      expect((await service.prune(CTX)).trimmed).toEqual([]);
    });

    it("goes back to keeping everything when a later setting says keep", async () => {
      const { service, store, clock } = await open();
      const v1 = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "manual" });
      await service.update(CTX, { id: v1.id, text: "Use bun in this repo", source: "manual" });
      await apply(store, groupSetting("trim", { at: START_MS + 1, device: DEV_B }));
      await apply(store, groupSetting("keep", { at: START_MS + 2, device: DEV_B }));
      clock.advance(91 * DAY_MS);
      expect((await service.prune(CTX)).trimmed).toEqual([]);
    });

    it("never trims a demoted fork successor", async () => {
      resetOpBuilders();
      const { service, store } = await open();
      const old = START_MS - 100 * DAY_MS;
      const root = remember({ text: "Use pnpm in this repo" }, { at: old, createdAt: old });
      const left = revise(root.opId, { text: "Use bun in this repo" }, { at: old + 1_000, createdAt: old + 1_000 });
      const right = revise(root.opId, { text: "Use npm in this repo" }, { at: old + 2_000, createdAt: old + 2_000, device: DEV_B });
      await apply(store, root, left, right);
      await apply(store, groupSetting("trim", { at: START_MS - 99 * DAY_MS, device: DEV_B }));
      const chain = await store.memories.chain(root.opId);
      const demoted = chain.filter((record) => record.forkDemoted);
      expect(demoted).toHaveLength(1);
      const demotedId = demoted[0]?.id ?? "";
      const result = await service.prune(CTX);
      expect(result.trimmed).toEqual([root.opId]);
      expect(await store.memories.get(demotedId)).toMatchObject({ trimmedBy: null });
      expect((await store.memories.get(demotedId))?.content).not.toBeNull();
    });
  });
}
