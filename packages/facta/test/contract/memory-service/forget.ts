import { describe, expect, it } from "vitest";
import { CTX, SCOPE, useService, type MakeStore } from "./harness.ts";

export function forgetContract(makeStore: MakeStore): void {
  describe("forget", () => {
    const open = useService(makeStore);

    it("forgets every version of the chain and drops their content", async () => {
      const { service, store } = await open();
      const v1 = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      const v2 = await service.update(CTX, { id: v1.id, text: "Use bun in this repo", source: "agent" });
      const result = await service.forget(CTX, { id: v1.id });
      expect(result.status).toBe("forgotten");
      for (const id of [v1.id, v2.id]) {
        const record = await store.memories.get(id);
        expect(record).toMatchObject({ status: "forgotten", headId: null, content: null });
      }
      expect((await store.memories.heads({}, { limit: 200 })).items).toEqual([]);
      expect((await store.ops.header(v1.id))?.contentDropped).toBe(true);
      expect((await store.ops.header(v2.id))?.contentDropped).toBe(true);
    });

    it("lists every non-forgotten version of the chain in one Forget op", async () => {
      const { service, store } = await open();
      const v1 = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      const v2 = await service.update(CTX, { id: v1.id, text: "Use bun in this repo", source: "agent" });
      const v3 = await service.update(CTX, { id: v1.id, text: "Use npm in this repo", source: "agent" });
      await service.forget(CTX, { id: v2.id });
      const forgets = (await store.ops.since({}, 1000)).ops.filter((op) => op.structure.type === "forget/v1");
      expect(forgets).toHaveLength(1);
      const structure = forgets[0]?.structure;
      if (structure?.type !== "forget/v1") throw new Error("expected a Forget op");
      expect(structure.target).toBe(v3.id);
      expect([...structure.versions].sort()).toEqual([v1.id, v2.id, v3.id].sort());
      expect(forgets[0]?.content).toBeNull();
    });

    it("does not touch other memories", async () => {
      const { service, store } = await open();
      const a = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      const b = await service.remember(CTX, { text: "Prefer small commits", scope: SCOPE, source: "agent" });
      await service.forget(CTX, { id: a.id });
      expect((await store.memories.get(b.id))?.status).toBe("live");
    });

    it("returns already_forgotten and appends nothing the second time", async () => {
      const { service, store } = await open();
      const first = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      await service.forget(CTX, { id: first.id });
      const frontier = await store.ops.frontier();
      const again = await service.forget(CTX, { id: first.id });
      expect(again.status).toBe("already_forgotten");
      expect(await store.ops.frontier()).toEqual(frontier);
    });

    it("rejects an unknown id with NotFoundError", async () => {
      const { service } = await open();
      await expect(service.forget(CTX, { id: "00000000-0000-7000-8000-000000000000" })).rejects.toMatchObject({
        code: "not_found",
      });
    });
  });
}
