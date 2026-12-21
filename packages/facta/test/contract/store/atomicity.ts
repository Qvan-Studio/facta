import { beforeEach, describe, expect, it } from "vitest";
import { reduceComponent } from "../../../src/core/reduce/index.ts";
import { forget, remember, resetOpBuilders, revise } from "../../support/ops.ts";
import { apply, expectUnchanged, useStores, type MakeStore } from "../harness.ts";

export function atomicityContract(makeStore: MakeStore): void {
  describe("transact atomicity", () => {
    const open = useStores(makeStore);
    beforeEach(resetOpBuilders);

    it("leaves every read exactly as before when the callback throws after append, dropBody and replaceComponent", async () => {
      const store = await open();
      const r = remember({ text: "Use pnpm here" });
      const v2 = revise(r.opId, { text: "Use pnpm everywhere" });
      await apply(store, r, v2);
      const f = forget(r.opId, [r.opId, v2.opId]);
      const boom = new Error("boom");

      await expectUnchanged(store, [r.opId, v2.opId], "pnpm", async () => {
        const failed = store.transact((tx) => {
          tx.ops.append(f);
          const state = reduceComponent(tx.ops.component(f));
          state.contentToDrop.forEach((id) => tx.ops.dropBody(id));
          tx.memories.replaceComponent(state);
          throw boom;
        });
        await expect(failed).rejects.toBe(boom);
      });
      expect((await store.ops.header(f.opId))).toBeNull();
      expect((await store.memories.get(v2.opId))?.status).toBe("live");
    });

    it("rejects a callback that returns a promise with TypeError and writes nothing", async () => {
      const store = await open();
      const r = remember();
      await expectUnchanged(store, [r.opId], "pnpm", async () => {
        const failed = store.transact(async (tx) => {
          tx.ops.append(r);
        });
        await expect(failed).rejects.toBeInstanceOf(TypeError);
      });
      expect(await store.ops.frontier()).toEqual({});
    });

    it("rejects a transact started inside another one's callback, and the outer one still commits", async () => {
      const store = await open();
      const r = remember();
      let inner: Promise<unknown> = Promise.resolve();
      await store.transact((tx) => {
        inner = store.transact(() => 1).then(
          () => "resolved",
          (error: unknown) => error,
        );
        tx.ops.append(r);
      });
      expect(await inner).toBeInstanceOf(Error);
      expect(await store.ops.header(r.opId)).not.toBeNull();
    });

    it("commits two concurrent transacts, one after the other", async () => {
      const store = await open();
      const r = remember({ text: "Use pnpm here" });
      const v2 = revise(r.opId, { text: "Use pnpm everywhere" });
      const results = await Promise.all([apply(store, r), apply(store, v2)]);
      expect(results.map((x) => x.inserted)).toEqual([[r.opId], [v2.opId]]);
      expect((await store.memories.get(r.opId))?.status).toBe("superseded");
      expect((await store.memories.get(v2.opId))?.status).toBe("live");
    });

    it("still accepts a transact after a failed one", async () => {
      const store = await open();
      await expect(
        store.transact(() => {
          throw new Error("first fails");
        }),
      ).rejects.toThrow("first fails");
      const r = remember();
      await expect(apply(store, r)).resolves.toMatchObject({ inserted: [r.opId] });
    });

    it("returns the callback's value", async () => {
      const store = await open();
      await expect(store.transact(() => 42)).resolves.toBe(42);
    });

    it("does not let a leaked tx write after its callback ended", async () => {
      const store = await open();
      let leaked: Parameters<Parameters<typeof store.transact>[0]>[0] | undefined;
      await store.transact((tx) => {
        leaked = tx;
      });
      expect(() => leaked?.ops.append(remember())).toThrow();
      expect(await store.ops.frontier()).toEqual({});
    });
  });
}
