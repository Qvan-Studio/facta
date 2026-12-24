import { createFakeEmbedder } from "../../src/adapters/embedder-fake/fake-embedder.ts";
import type { MemoryRelay } from "../../src/adapters/transport-memory/index.ts";
import { createMemoryService, type MemoryService } from "../../src/app/index.ts";
import type { SyncParts } from "../../src/app/sync-parts.ts";
import { RELAY, type Replica } from "./sync/replica.ts";

/* What the three device commands are given, for a replica on the in-memory relay. */

export const partsOf = (on: Replica, relay: MemoryRelay, extra: Partial<SyncParts> = {}): SyncParts => ({
  relayUrl: RELAY,
  store: on.store,
  crypto: on.crypto,
  clock: on.clock,
  connect: (syncGroupId) => relay.transportFor({ deviceId: on.crypto.device().deviceId, syncGroupId }),
  log: (event) => void on.logs.push(event),
  ...extra,
});

/** A memory service under the device id the key file has now, as a process started after a reset. */
export const memoryOf = (on: Replica): MemoryService =>
  createMemoryService({
    store: on.store,
    embedder: createFakeEmbedder(),
    clock: on.clock,
    device: { deviceId: on.crypto.device().deviceId, syncGroupId: on.syncGroupId() },
  });
