import type { Store } from "../../src/core/ports/index.ts";
import { override } from "../contract/memory-service/harness.ts";
import { createMemoryStore } from "../../src/adapters/memory/index.ts";
import { createFakeEmbedder } from "../../src/adapters/embedder-fake/fake-embedder.ts";
import { createMemoryService, type AppDeps, type CallContext } from "../../src/app/index.ts";
import { FakeClock } from "../support/fake-clock.ts";
import { testDeviceId } from "../support/ops.ts";

export const CTX: CallContext = { agent: "test-agent", sessionId: "session-1" };
export const SCOPE = "repo:acme/widgets" as const;

export function makeDeps(overrides: Partial<AppDeps> = {}): AppDeps & { readonly clock: FakeClock } {
  const clock = new FakeClock(Date.UTC(2026, 0, 1));
  return {
    store: createMemoryStore(),
    embedder: createFakeEmbedder(),
    device: { deviceId: testDeviceId("dev-a"), syncGroupId: "AAAAAAAAAAAAAAAAAAAAAA" },
    ...overrides,
    clock: (overrides.clock as FakeClock | undefined) ?? clock,
  };
}

export function makeService(overrides: Partial<AppDeps> = {}) {
  const deps = makeDeps(overrides);
  return { deps, service: createMemoryService(deps) };
}

/** A store whose `transact` always rejects with `error`; reads still hit the real store. */
export function rejectingTransact(store: Store, error: Error): Store {
  return override(store, { transact: () => Promise.reject(error) });
}
