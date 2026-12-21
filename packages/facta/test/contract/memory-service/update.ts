import { describe, expect, it } from "vitest";
import { NotFoundError } from "../../../src/app/index.ts";
import { CTX, SCOPE, useService, type MakeStore } from "./harness.ts";

const UNKNOWN_ID = "00000000-0000-7000-8000-000000000000";

export function updateContract(makeStore: MakeStore): void {
  describe("update", () => {
    const open = useService(makeStore);

    it("appends a new head with the new text and merged attributes", async () => {
      const { service, store } = await open();
      const first = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, tags: ["a"], source: "manual" });
      const updated = await service.update(CTX, { id: first.id, text: "Use bun in this repo", tags: ["b"], source: "agent" });
      expect(updated).toMatchObject({ revisedId: first.id });
      const head = await store.memories.get(updated.id);
      expect(head).toMatchObject({ status: "live", source: "manual" });
      expect(head?.content).toMatchObject({ text: "Use bun in this repo", scope: SCOPE, tags: ["a", "b"] });
      expect((await store.memories.get(first.id))?.status).toBe("superseded");
    });

    it("revises the current head when given a non-head id", async () => {
      const { service, store } = await open();
      const v1 = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      const v2 = await service.update(CTX, { id: v1.id, text: "Use bun in this repo", source: "agent" });
      const v3 = await service.update(CTX, { id: v1.id, text: "Use npm in this repo", source: "agent" });
      expect(v3.revisedId).toBe(v2.id);
      expect((await store.memories.chain(v1.id)).map((r) => r.id).sort()).toEqual([v1.id, v2.id, v3.id].sort());
      expect((await store.memories.get(v1.id))?.headId).toBe(v3.id);
    });

    it("does not deduplicate: updating to near-identical text still appends a version", async () => {
      const { service, store } = await open();
      const v1 = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      const v2 = await service.update(CTX, { id: v1.id, text: "Use pnpm in this repo!", source: "agent" });
      expect(v2.id).not.toBe(v1.id);
      expect((await store.memories.chain(v1.id)).length).toBe(2);
    });

    it("redacts the new text", async () => {
      const { service, store } = await open();
      const first = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      const token = "ghp" + "_" + "y".repeat(36);
      const updated = await service.update(CTX, { id: first.id, text: `token ${token}`, source: "agent" });
      expect(updated.redactions.length).toBeGreaterThan(0);
      expect(JSON.stringify((await store.ops.since({}, 1000)).ops)).not.toContain(token);
    });

    it("rejects an unknown id with NotFoundError", async () => {
      const { service } = await open();
      await expect(service.update(CTX, { id: UNKNOWN_ID, text: "x", source: "manual" })).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(service.update(CTX, { id: UNKNOWN_ID, text: "x", source: "manual" })).rejects.toBeInstanceOf(NotFoundError);
    });

    it("rejects a forgotten id with NotFoundError", async () => {
      const { service } = await open();
      const first = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      await service.forget(CTX, { id: first.id });
      await expect(service.update(CTX, { id: first.id, text: "x", source: "manual" })).rejects.toBeInstanceOf(NotFoundError);
    });
  });
}
