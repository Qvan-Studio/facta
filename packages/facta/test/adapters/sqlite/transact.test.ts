import { stat } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createSqliteStore } from "../../../src/adapters/sqlite/index.ts";
import { NestedTransactionError } from "../../../src/adapters/sqlite/write-lock.ts";
import { NotImplementedError } from "../../../src/adapters/sqlite/not-implemented.ts";
import type { Store } from "../../../src/core/ports/index.ts";
import { remember, resetOpBuilders, revise } from "../../support/ops.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

describe("sqlite transact", () => {
  const tempDir = useTempDirs();
  const stores: Store[] = [];
  beforeEach(resetOpBuilders);
  async function open(): Promise<{ store: Store; path: string }> {
    const path = join(await tempDir(), "facta.db");
    const store = await createSqliteStore({ path });
    stores.push(store);
    return { store, path };
  }
  // useTempDirs removes the directory after each test; close the stores first.
  const closeAll = async (): Promise<void> => {
    await Promise.all(stores.splice(0).map((s) => s.close()));
  };
  const withStore = (body: (ctx: { store: Store; path: string }) => Promise<void>) => async (): Promise<void> => {
    try {
      await body(await open());
    } finally {
      await closeAll();
    }
  };

  it(
    "rejects a callback that returns a promise with TypeError and rolls back its first append",
    withStore(async ({ store }) => {
      const r = remember();
      const failed = store.transact(async (tx) => {
        tx.ops.append(r);
      });
      await expect(failed).rejects.toThrow(new TypeError("transact callback must be synchronous"));
      expect(await store.ops.header(r.opId)).toBeNull();
      expect(await store.ops.frontier()).toEqual({});
    }),
  );

  it(
    "rejects with the thrown error and writes nothing when the callback throws",
    withStore(async ({ store }) => {
      const r = remember();
      const boom = new Error("boom");
      await expect(
        store.transact((tx) => {
          tx.ops.append(r);
          throw boom;
        }),
      ).rejects.toBe(boom);
      expect(await store.ops.frontier()).toEqual({});
    }),
  );

  it(
    "accepts a transact after a failed one and returns the callback's value",
    withStore(async ({ store }) => {
      await expect(store.transact(() => { throw new Error("first fails"); })).rejects.toThrow("first fails");
      await expect(store.transact(() => 42)).resolves.toBe(42);
    }),
  );

  it(
    "rejects a nested transact with NestedTransactionError and still commits the outer one",
    withStore(async ({ store }) => {
      const r = remember();
      let inner: Promise<unknown> = Promise.resolve();
      await store.transact((tx) => {
        inner = store.transact(() => 1).then(
          () => "resolved",
          (error: unknown) => error,
        );
        tx.ops.append(r);
      });
      expect(await inner).toBeInstanceOf(NestedTransactionError);
      expect(await store.ops.header(r.opId)).not.toBeNull();
    }),
  );

  it(
    "runs concurrent transacts one after another in call order",
    withStore(async ({ store }) => {
      const order: number[] = [];
      const ops = [remember({ text: "one" }), remember({ text: "two" }), remember({ text: "three" })];
      const results = await Promise.all(
        ops.map((op, i) =>
          store.transact((tx) => {
            order.push(i);
            return tx.ops.append(op);
          }),
        ),
      );
      expect(order).toEqual([0, 1, 2]);
      expect(results).toEqual(["inserted", "inserted", "inserted"]);
      const seqOrder = (await store.ops.since({}, 10)).ops.map((o) => o.opId);
      expect(seqOrder).toEqual(ops.map((o) => o.opId));
    }),
  );

  it(
    "does not let a leaked tx write after its callback ended",
    withStore(async ({ store }) => {
      let leaked: Parameters<Parameters<Store["transact"]>[0]>[0] | undefined;
      await store.transact((tx) => {
        leaked = tx;
      });
      expect(() => leaked?.ops.append(remember())).toThrow();
      expect(await store.ops.frontier()).toEqual({});
    }),
  );

  it(
    "leaves a rolled-back transaction's rows out of op_targets as well",
    withStore(async ({ store }) => {
      const r = remember();
      const v2 = revise(r.opId);
      await expect(
        store.transact((tx) => {
          tx.ops.append(r);
          tx.ops.append(v2);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await store.ops.forComponent(r.opId)).toEqual([]);
    }),
  );

  it(
    "fails with NotImplementedError('#16') from replaceComponent and the memory, usage and vector methods",
    withStore(async ({ store }) => {
      const failure = await store
        .transact((tx) => tx.memories.replaceComponent({} as never))
        .then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(NotImplementedError);
      expect((failure as NotImplementedError).issue).toBe("#16");
      await expect(store.memories.get("0197a000-0000-7000-8000-000000000000")).rejects.toBeInstanceOf(NotImplementedError);
      await expect(store.usage.usage([])).rejects.toBeInstanceOf(NotImplementedError);
      await expect(store.vectors.backlog("fp")).rejects.toBeInstanceOf(NotImplementedError);
    }),
  );

  describe("after-commit checkpoint", () => {
    async function walSize(path: string): Promise<number> {
      return (await stat(`${path}-wal`)).size;
    }

    it(
      "leaves a WAL behind an ordinary commit",
      withStore(async ({ store, path }) => {
        await store.transact((tx) => tx.ops.append(remember()));
        expect(await walSize(path)).toBeGreaterThan(0);
      }),
    );

    it(
      "truncates the WAL after a transaction that dropped a body",
      withStore(async ({ store, path }) => {
        const r = remember({ text: "Use pnpm here" });
        await store.transact((tx) => tx.ops.append(r));
        await store.transact((tx) => tx.ops.dropBody(r.opId));
        expect(await walSize(path)).toBe(0);
      }),
    );

    it(
      "does not checkpoint after a transaction that dropped a body and then rolled back",
      withStore(async ({ store, path }) => {
        const r = remember({ text: "Use pnpm here" });
        await store.transact((tx) => tx.ops.append(r));
        await expect(
          store.transact((tx) => {
            tx.ops.dropBody(r.opId);
            throw new Error("boom");
          }),
        ).rejects.toThrow("boom");
        expect(await walSize(path)).toBeGreaterThan(0);
        expect((await store.ops.header(r.opId))?.contentDropped).toBe(false);
      }),
    );
  });
});
