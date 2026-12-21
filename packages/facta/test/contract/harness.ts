import { afterEach, expect } from "vitest";
import { applyOpsInTx, type ApplyResult } from "../../src/app/apply-ops.ts";
import type { MemoryId } from "../../src/core/op/ids.ts";
import type { Op } from "../../src/core/op/types.ts";
import type { Store } from "../../src/core/ports/index.ts";

export type MakeStore = () => Promise<Store>;

/** Opens stores on demand and closes every one after the test. Call inside `describe`. */
export function useStores(makeStore: MakeStore): MakeStore {
  const opened: Store[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((store) => store.close()));
  });
  return async () => {
    const store = await makeStore();
    opened.push(store);
    return store;
  };
}

/** One transaction per call: how a service writes. */
export function apply(store: Store, ...ops: readonly Op[]): Promise<ApplyResult> {
  return store.transact((tx) => applyOpsInTx(tx, ops));
}

export interface StoreSnapshot {
  readonly since: unknown;
  readonly frontier: unknown;
  readonly rows: unknown;
  readonly heads: unknown;
  readonly search: unknown;
  readonly chains: unknown;
  readonly prune: unknown;
}

/** Everything the atomicity tests compare before and after a failed transaction. */
export async function snapshot(store: Store, ids: readonly MemoryId[], text: string): Promise<StoreSnapshot> {
  const scopes = ["repo:acme/widgets" as const, "global" as const];
  return {
    since: await store.ops.since({}, 1000),
    frontier: await store.ops.frontier(),
    rows: await Promise.all(ids.map((id) => store.memories.get(id))),
    heads: await store.memories.heads({ statuses: ["live", "expired"] }, { limit: 200 }),
    search: await store.memories.hybridSearch({ text, vector: null, scopes, k: 50 }),
    chains: await Promise.all(ids.map((id) => store.memories.chain(id))),
    prune: await store.memories.pruneCandidates({ cursor: null, limit: 500 }),
  };
}

export async function expectUnchanged(
  store: Store,
  ids: readonly MemoryId[],
  text: string,
  act: () => Promise<unknown>,
): Promise<void> {
  const before = await snapshot(store, ids, text);
  await act();
  expect(await snapshot(store, ids, text)).toEqual(before);
}
