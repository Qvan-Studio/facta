import { afterEach } from "vitest";
import { createFakeEmbedder } from "../../../src/adapters/embedder-fake/fake-embedder.ts";
import { createMemoryService, type AppDeps, type CallContext, type MemoryService } from "../../../src/app/index.ts";
import type { Op, OpType, TouchKind } from "../../../src/core/op/types.ts";
import type { Embedder, MemoryReads, Store, StoreTx, UsageStore } from "../../../src/core/ports/index.ts";
import { FakeClock } from "../../support/fake-clock.ts";
import { testDeviceId } from "../../support/ops.ts";

export type MakeStore = () => Promise<Store>;

export const CTX: CallContext = { agent: "test-agent", sessionId: "session-1" };
export const SCOPE = "repo:acme/widgets" as const;
export const OTHER_SCOPE = "repo:acme/gadgets" as const;
export const START_MS = Date.UTC(2026, 0, 1);

export interface Harness {
  readonly store: Store;
  readonly deps: AppDeps;
  readonly service: MemoryService;
  readonly clock: FakeClock;
  readonly embedder: Embedder;
}

export interface HarnessOverrides {
  readonly embedder?: Embedder;
  /** Wraps the store the service sees; reads in the test still go to the real store. */
  readonly wrapStore?: (store: Store) => Store;
}

/** Opens stores on demand, closes them after each test, and builds a service around each. Call inside `describe`. */
export function useService(makeStore: MakeStore): (overrides?: HarnessOverrides) => Promise<Harness> {
  const opened: Store[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((store) => store.close()));
  });
  return async (overrides = {}) => {
    const store = await makeStore();
    opened.push(store);
    const clock = new FakeClock(START_MS);
    const embedder = overrides.embedder ?? createFakeEmbedder();
    const deps: AppDeps = {
      store: overrides.wrapStore === undefined ? store : overrides.wrapStore(store),
      embedder,
      clock,
      device: { deviceId: testDeviceId("dev-a"), syncGroupId: "AAAAAAAAAAAAAAAAAAAAAA" },
    };
    return { store, deps, service: createMemoryService(deps), clock, embedder };
  };
}

/** An embedder that always rejects, like a model that failed to load. */
export function failingEmbedder(fingerprint = "fake-bow|768|v1"): Embedder {
  return {
    fingerprint,
    dimensions: 768,
    embed: () => Promise.reject(new Error("model unavailable")),
  };
}

/** A made-up GitHub-style token, built by concatenation so no literal secret is committed. */
export function fakeGithubToken(): string {
  return "ghp" + "_" + "x".repeat(36);
}

/** Overrides some members of `target`, forwarding the rest (bound, so class-based adapters work). */
export function override<T extends object>(target: T, replacements: Partial<T>): T {
  return new Proxy(target, {
    get(t, property) {
      if (property in replacements) return (replacements as Record<string | symbol, unknown>)[property];
      const value: unknown = Reflect.get(t, property, t);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(t) : value;
    },
  });
}

/** A store whose transactions run `fn` against `wrapTx(tx)`. */
export function withTx(store: Store, wrapTx: (tx: StoreTx) => StoreTx): Store {
  return override(store, {
    transact: <T>(fn: (tx: StoreTx) => T) => store.transact((tx) => fn(wrapTx(tx))),
  });
}

/** A store whose `memories` reads are partly replaced. */
export function withMemoryReads(store: Store, replacements: Partial<MemoryReads>): Store {
  return override(store, { memories: override(store.memories, replacements) });
}

/** A store whose `usage` methods are partly replaced. */
export function withUsage(store: Store, replacements: Partial<UsageStore>): Store {
  return override(store, { usage: override(store.usage, replacements) });
}

/** Every stored op whose structure type is `type`, order-key ascending. */
export async function opsOfType(store: Store, type: OpType): Promise<Op[]> {
  return (await store.ops.since({}, 1000)).ops.filter((op) => op.structure.type === type);
}

/** The `kind` of every stored Touch, order-key ascending. */
export async function touchKinds(store: Store): Promise<TouchKind[]> {
  return (await opsOfType(store, "touch/v1")).flatMap((op) => (op.structure.type === "touch/v1" ? [op.structure.kind] : []));
}
