import { describe, expect, it } from "vitest";
import { ConflictError } from "../../../src/app/index.ts";
import type { MemoryRecord } from "../../../src/core/ports/index.ts";
import { CTX, SCOPE, useService, withMemoryReads, withTx, type MakeStore } from "./harness.ts";

export function atomicityContract(makeStore: MakeStore): void {
  describe("write atomicity", () => {
    const open = useService(makeStore);

    it("leaves no op behind when the materialized rows cannot be replaced", async () => {
      const { service, store } = await open({
        wrapStore: (inner) =>
          withTx(inner, (tx) => ({
            ops: tx.ops,
            memories: {
              replaceComponent: () => {
                throw new Error("disk full");
              },
            },
          })),
      });
      await expect(
        service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" }),
      ).rejects.toThrow("disk full");
      expect(await store.ops.frontier()).toEqual({});
      expect((await store.ops.since({}, 1000)).ops).toEqual([]);
      expect((await store.memories.heads({}, { limit: 200 })).items).toEqual([]);
    });

    it("leaves no op behind for forget, pin and update either", async () => {
      let failing = false;
      const { service, store } = await open({
        wrapStore: (inner) =>
          withTx(inner, (tx) =>
            failing
              ? {
                  ops: tx.ops,
                  memories: {
                    replaceComponent: () => {
                      throw new Error("disk full");
                    },
                  },
                }
              : tx,
          ),
      });
      const first = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      const before = await store.ops.frontier();
      failing = true;
      await expect(service.forget(CTX, { id: first.id })).rejects.toThrow("disk full");
      await expect(service.pin(CTX, { id: first.id, value: true })).rejects.toThrow("disk full");
      await expect(service.update(CTX, { id: first.id, text: "Use bun", source: "agent" })).rejects.toThrow("disk full");
      expect(await store.ops.frontier()).toEqual(before);
      expect((await store.ops.since({}, 1000)).ops).toHaveLength(1);
      expect((await store.memories.get(first.id))?.status).toBe("live");
    });
  });

  describe("conflict handling", () => {
    const open = useService(makeStore);
    const staleHit = (id: string) => () => Promise.resolve([{ id, similarity: 1 }]);

    it("retries once when the revised memory was forgotten between search and commit", async () => {
      let armed = false;
      let searches = 0;
      let forgetIt: (id: string) => Promise<unknown> = () => Promise.resolve();
      const { service, store } = await open({
        wrapStore: (inner) =>
          withMemoryReads(inner, {
            nearestInScope: async (scope, query, k) => {
              searches += 1;
              const hits = await inner.memories.nearestInScope(scope, query, k);
              const hit = hits[0];
              if (armed && hit !== undefined) {
                armed = false;
                await forgetIt(hit.id);
              }
              return hits;
            },
          }),
      });
      forgetIt = (id) => service.forget(CTX, { id });
      const first = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      armed = true;
      searches = 0;
      const second = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      expect(searches).toBe(2);
      expect(second.action).toBe("created");
      expect((await store.memories.get(first.id))?.status).toBe("forgotten");
      expect((await store.memories.get(second.id))?.status).toBe("live");
    });

    it("rejects with ConflictError after the second attempt and leaves no op behind", async () => {
      let stale: MemoryRecord | null = null;
      let useStale = false;
      const { service, store } = await open({
        wrapStore: (inner) =>
          withMemoryReads(inner, {
            nearestInScope: (scope, query, k) =>
              useStale && stale !== null ? staleHit(stale.id)() : inner.memories.nearestInScope(scope, query, k),
            get: (id) => (useStale && stale?.id === id ? Promise.resolve(stale) : inner.memories.get(id)),
          }),
      });
      const first = await service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
      stale = await store.memories.get(first.id);
      await service.forget(CTX, { id: first.id });
      const before = await store.ops.since({}, 1000);
      useStale = true;
      await expect(
        service.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" }),
      ).rejects.toBeInstanceOf(ConflictError);
      expect(await store.ops.since({}, 1000)).toEqual(before);
    });
  });
}
