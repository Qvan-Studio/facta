import { describe, expect, it } from "vitest";
import { createMemoryService, InvalidInputError, type MemoryService } from "../../../src/app/index.ts";
import type { MemoryReads, Store } from "../../../src/core/ports/index.ts";
import { supersede } from "../../support/ops.ts";
import { apply } from "../harness.ts";
import { CTX, failingEmbedder, SCOPE, useService, withMemoryReads, type MakeStore } from "./harness.ts";

const TEXT = "Use pnpm in this repo";
const EXTRACTED: Parameters<MemoryService["rememberExtracted"]>[1] = {
  text: "use pnpm in this repo!",
  scope: SCOPE,
  kind: "gotcha",
  tags: ["new"],
};

/** Everything a dropped fact must leave as it was. */
async function snapshot(store: Store, id: string) {
  return {
    head: await store.memories.get(id),
    chain: await store.memories.chain(id),
    heads: (await store.memories.heads({}, { limit: 200 })).items,
    ops: (await store.ops.since({}, 1000)).ops,
  };
}

export function rememberExtractedContract(makeStore: MakeStore): void {
  describe("rememberExtracted", () => {
    const open = useService(makeStore);

    it("writes nothing when the nearest memory was written by the user", async () => {
      const { service, store } = await open();
      const manual = await service.remember(CTX, { text: TEXT, scope: SCOPE, tags: ["mine"], source: "manual" });
      const before = await snapshot(store, manual.id);
      expect(await service.rememberExtracted(CTX, EXTRACTED)).toBeNull();
      expect(await snapshot(store, manual.id)).toEqual(before);
    });

    it("revises a memory an agent saved", async () => {
      const { service, store } = await open();
      const agent = await service.remember(CTX, { text: TEXT, scope: SCOPE, source: "agent" });
      const result = await service.rememberExtracted(CTX, EXTRACTED);
      expect(result).toMatchObject({ action: "revised", revisedId: agent.id });
      expect((await store.memories.get(result?.id ?? ""))?.source).toBe("extracted");
    });

    it("writes nothing when the user later updated an agent's memory", async () => {
      const { service, store } = await open();
      const agent = await service.remember(CTX, { text: TEXT, scope: SCOPE, source: "agent" });
      const updated = await service.update(CTX, { id: agent.id, text: TEXT, source: "manual" });
      const before = await snapshot(store, updated.id);
      expect(await service.rememberExtracted(CTX, EXTRACTED)).toBeNull();
      expect(await snapshot(store, updated.id)).toEqual(before);
    });

    it("writes nothing when an earlier version in the chain was written by the user", async () => {
      const { service, store } = await open();
      const manual = await service.remember(CTX, { text: "Release on Tuesdays", scope: SCOPE, source: "manual" });
      const agent = await service.remember(CTX, { text: TEXT, scope: SCOPE, source: "agent" });
      // A duplicate link made after a sync: the head is the agent's, the chain holds the user's.
      await apply(store, supersede(manual.id, agent.id));
      const before = await snapshot(store, agent.id);
      expect(before.head?.source).toBe("agent");
      expect(await service.rememberExtracted(CTX, EXTRACTED)).toBeNull();
      expect(await snapshot(store, agent.id)).toEqual(before);
    });

    it("creates a memory when there is no embedding to compare", async () => {
      const { service, store, deps } = await open();
      await service.remember(CTX, { text: TEXT, scope: SCOPE, source: "manual" });
      const broken = createMemoryService({ ...deps, embedder: failingEmbedder() });
      expect(await broken.rememberExtracted(CTX, EXTRACTED)).toMatchObject({ action: "created" });
      expect((await store.memories.heads({}, { limit: 200 })).items).toHaveLength(2);
    });

    it("cannot be bypassed through remember", async () => {
      const { service, store } = await open();
      const input = { text: TEXT, scope: SCOPE, source: "extracted" } as unknown as Parameters<MemoryService["remember"]>[1];
      await expect(service.remember(CTX, input)).rejects.toBeInstanceOf(InvalidInputError);
      await expect(service.rememberExtracted(CTX, input)).rejects.toBeInstanceOf(InvalidInputError);
      expect((await store.ops.since({}, 1000)).ops).toEqual([]);
    });

    // The user's update lands while an extracted fact is being saved: after the search, or after
    // the previous record was read. Both must end with the user's text as the only head.
    it.each(["nearestInScope", "get"] as const)("keeps the user's text when it arrives right after %s", async (read) => {
      let update: (() => Promise<unknown>) | null = null;
      const after = async <T>(value: Promise<T>): Promise<T> => {
        const result = await value;
        const pending = update;
        update = null;
        await pending?.();
        return result;
      };
      const { service, store } = await open({
        wrapStore: (inner) => {
          const reads: Partial<MemoryReads> =
            read === "get"
              ? { get: (id) => after(inner.memories.get(id)) }
              : { nearestInScope: (scope, query, k) => after(inner.memories.nearestInScope(scope, query, k)) };
          return withMemoryReads(inner, reads);
        },
      });
      const agent = await service.remember(CTX, { text: TEXT, scope: SCOPE, source: "agent" });
      update = () => service.update(CTX, { id: agent.id, text: `${TEXT}.`, source: "manual" });
      expect(await service.rememberExtracted(CTX, EXTRACTED)).toBeNull();
      const heads = (await store.memories.heads({}, { limit: 200 })).items;
      expect(heads.map((m) => [m.source, m.content?.text])).toEqual([["manual", `${TEXT}.`]]);
      expect((await store.ops.since({}, 1000)).ops).toHaveLength(2);
    });
  });
}
