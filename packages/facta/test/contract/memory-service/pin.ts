import { describe, expect, it } from "vitest";
import { CTX, SCOPE, useService, type MakeStore } from "./harness.ts";

const UNKNOWN_ID = "00000000-0000-7000-8000-000000000000";

export function pinContract(makeStore: MakeStore): void {
  describe("pin", () => {
    const open = useService(makeStore);

    it("pins the chain's head and appends one Pin op for a repeated value", async () => {
      const { service, store } = await open();
      const first = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      expect(await service.pin(CTX, { id: first.id, value: true })).toEqual({ changed: true });
      const afterFirst = await store.ops.frontier();
      expect(await service.pin(CTX, { id: first.id, value: true })).toEqual({ changed: false });
      expect(await store.ops.frontier()).toEqual(afterFirst);
      expect((await store.memories.get(first.id))?.pinned).toBe(true);
      const pins = (await store.ops.since({}, 1000)).ops.filter((op) => op.structure.type === "pin/v1");
      expect(pins).toHaveLength(1);
    });

    it("unpins, and pinning through a non-head id targets the head", async () => {
      const { service, store } = await open();
      const v1 = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      const v2 = await service.update(CTX, { id: v1.id, text: "Use bun in this repo", source: "agent" });
      await service.pin(CTX, { id: v1.id, value: true });
      expect((await store.memories.get(v2.id))?.pinned).toBe(true);
      expect(await service.pin(CTX, { id: v2.id, value: false })).toEqual({ changed: true });
      expect((await store.memories.get(v2.id))?.pinned).toBe(false);
    });

    it("rejects unknown and forgotten ids with NotFoundError", async () => {
      const { service } = await open();
      await expect(service.pin(CTX, { id: UNKNOWN_ID, value: true })).rejects.toMatchObject({ code: "not_found" });
      const first = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      await service.forget(CTX, { id: first.id });
      await expect(service.pin(CTX, { id: first.id, value: true })).rejects.toMatchObject({ code: "not_found" });
    });
  });
}
