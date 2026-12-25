import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemoryStore } from "../../src/adapters/memory/index.ts";
import { createSqliteStore } from "../../src/adapters/sqlite/index.ts";
import { rereduceInTx } from "../../src/app/apply-ops.ts";
import { DAY_MS } from "../../src/core/keeper.ts";
import type { Store } from "../../src/core/ports/index.ts";
import { apply } from "../contract/harness.ts";
import { expire, forget, remember, resetOpBuilders, revise, trim } from "../support/ops.ts";
import { useTempDirs } from "../support/temp-dir.ts";

const T0 = Date.UTC(2026, 0, 1);
const day = (n: number): number => T0 + n * DAY_MS;
const texts = async (store: Store, id: string) => (await store.memories.chain(id)).map((m) => m.content?.text ?? null);

/** Every op marked as on the relay, so that whatever was queued is ready. */
async function queued(store: Store, ...ids: string[]): Promise<readonly string[]> {
  await store.transact((tx) => tx.sync.setPushState(ids, "complete"));
  return [...(await store.sync.relayDeletesReady(100))].sort();
}

describe.each(["memory", "sqlite"] as const)("retention in apply-ops, %s store", (kind) => {
  const tempDir = useTempDirs();
  const stores: Store[] = [];
  beforeEach(resetOpBuilders);
  afterEach(async () => {
    await Promise.all(stores.splice(0).map((store) => store.close()));
  });
  const open = async (): Promise<Store> => {
    const store = kind === "memory" ? createMemoryStore() : await createSqliteStore({ path: join(await tempDir(), "f.db") });
    stores.push(store);
    return store;
  };

  it("queues a relay delete for exactly what a Forget drops, justified by that Forget", async () => {
    const store = await open();
    const first = remember({}, { at: day(0) });
    const second = revise(first.opId, { text: "Use pnpm 9" }, { at: day(1) });
    const other = remember({ text: "Deploy on Fridays" }, { at: day(1) });
    await apply(store, first, second, other);
    const gone = forget(second.opId, [first.opId, second.opId], { at: day(2) });
    await store.transact((tx) => tx.sync.recordContentGone(first.opId, first.deviceId, day(2)));
    await apply(store, gone);

    expect(await store.sync.relayDeletesQueued()).toBe(2);
    expect(await queued(store, first.opId, second.opId, other.opId)).toEqual([]); // not before the Forget is there
    expect(await queued(store, gone.opId)).toEqual([first.opId, second.opId].sort());
    expect(await store.sync.contentGone()).toEqual([]);
  });

  it("keeps the Trim as the reason for a trimmed version of a chain that also expired", async () => {
    const store = await open();
    const first = remember({ text: "Use pnpm" }, { at: day(0) });
    const second = revise(first.opId, { text: "Use pnpm 9" }, { at: day(1) });
    const trimmed = trim(first.opId, { at: day(100) });
    const gone = expire(second.opId, day(20), { at: day(200) });
    await apply(store, first, second, trimmed, gone);
    await store.transact((tx) => rereduceInTx(tx, [first.opId], day(291)));
    await store.transact((tx) => rereduceInTx(tx, [first.opId], day(292))); // the next day's sweep
    expect(await queued(store, first.opId, second.opId, gone.opId)).toEqual([second.opId]);
    expect(await queued(store, trimmed.opId)).toEqual([first.opId, second.opId].sort());
  });

  it("makes a held-back delete of expired content wait for the Forget that now justifies it", async () => {
    const store = await open();
    const first = remember({ text: "Use pnpm" }, { at: day(0) });
    const gone = expire(first.opId, day(20), { at: day(200) });
    await apply(store, first, gone);
    await store.transact((tx) => rereduceInTx(tx, [first.opId], day(291)));
    const forgotten = forget(first.opId, [first.opId], { at: day(300) });
    await apply(store, forgotten);
    expect(await queued(store, first.opId, gone.opId)).toEqual([]);
    expect(await queued(store, forgotten.opId)).toEqual([first.opId]);
  });

  it("never drops expired content on apply", async () => {
    const store = await open();
    const first = remember({ text: "Use pnpm" }, { at: day(0) });
    await apply(store, first, expire(first.opId, day(20), { at: day(200) }));
    await apply(store, expire(first.opId, day(21), { at: day(900) }));
    expect([await texts(store, first.opId), await store.sync.relayDeletesQueued()]).toEqual([["Use pnpm"], 0]);
  });

  it("drops and queues an expired component at day 91 and leaves it alone at day 89", async () => {
    const store = await open();
    const first = remember({ text: "Use pnpm" }, { at: day(0) });
    const second = revise(first.opId, { text: "Use pnpm 9" }, { at: day(1) });
    const gone = expire(second.opId, day(20), { at: day(200) });
    await apply(store, first, second, gone);
    const sweep = (nowDay: number) => store.transact((tx) => rereduceInTx(tx, [first.opId], day(nowDay)));

    expect((await sweep(289)).dropped).toEqual([]);
    expect([await texts(store, first.opId), await store.sync.relayDeletesQueued()]).toEqual([["Use pnpm", "Use pnpm 9"], 0]);

    await store.transact((tx) => tx.sync.recordContentGone(first.opId, first.deviceId, day(200)));
    expect((await sweep(291)).dropped).toEqual([first.opId, second.opId]);
    expect(await texts(store, first.opId)).toEqual([null, null]);
    expect(await queued(store, first.opId, second.opId, gone.opId)).toEqual([first.opId, second.opId].sort());
    expect(await store.sync.contentGone()).toEqual([]);
    expect((await sweep(292)).dropped).toEqual([]);
  });
});
