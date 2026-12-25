import { join } from "node:path";
import { createFakeEmbedder } from "../../../src/adapters/embedder-fake/fake-embedder.ts";
import { createNobleCrypto } from "../../../src/adapters/crypto-noble/index.ts";
import { createMemoryStore } from "../../../src/adapters/memory/index.ts";
import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import { createMemoryService, type MemoryService } from "../../../src/app/index.ts";
import { draftSyncIdentity } from "../../../src/app/sync-identity.ts";
import { createSyncService, type SyncDeps, type SyncLogEvent, type SyncService } from "../../../src/app/sync/index.ts";
import type { Crypto, Store, Transport } from "../../../src/core/ports/index.ts";
import { loadOrCreateDeviceIdentity } from "../../../src/home/identity.ts";
import { factaPaths } from "../../../src/home/paths.ts";
import { FakeClock } from "../../support/fake-clock.ts";

export const START = Date.UTC(2026, 0, 1);
export const SCOPE = "repo:acme/widgets" as const;
export const CTX = { agent: "test-agent", sessionId: "session-1" };
/** The origin every replica's transport stands for. */
export const RELAY = "https://relay.example.com";

/** How a replica reaches its relay. */
export type Connect = (client: { deviceId: string; syncGroupId: string; crypto: Crypto }) => Transport;

export interface Replica {
  readonly deviceId: string;
  readonly crypto: Crypto;
  readonly store: Store;
  readonly clock: FakeClock;
  readonly memory: MemoryService;
  readonly logs: SyncLogEvent[];
  readonly committed: { count: number };
  readonly transport: Transport;
  readonly sync: SyncService;
  syncGroupId(): string;
  deps(transport?: Transport): SyncDeps;
  /** A service of its own over the same store, as after a restart. */
  restart(transport?: Transport): SyncService;
  commitDeviceAdd(peer: Replica): Promise<void>;
}

let seeds = 100;

export type OpenStore = (dir: string) => Promise<Store>;

const memoryStore: OpenStore = async () => createMemoryStore();

export async function makeReplica(
  dir: string,
  connect: Connect,
  startMs = START,
  openStore: OpenStore = memoryStore,
): Promise<Replica> {
  const home = join(dir, "h");
  const device = await loadOrCreateDeviceIdentity(factaPaths({ FACTA_HOME: home }));
  const crypto = createNobleCrypto({ factaHome: home });
  const store = await openStore(dir);
  // Its own seed: two replicas drawing the same random bytes would mint the same op ids.
  const clock = new FakeClock(startMs, (seeds += 1));
  const logs: SyncLogEvent[] = [];
  const committed = { count: 0 };
  const syncGroupId = (): string => crypto.group()?.syncGroupId ?? device.syncGroupId;
  let transport: Transport | undefined;
  let service: SyncService | undefined;
  const connected = (): Transport =>
    (transport ??= connect({ deviceId: device.deviceId, syncGroupId: syncGroupId(), crypto }));
  const deps = (over = connected()): SyncDeps => ({
    store,
    transport: over,
    relayOrigin: RELAY,
    crypto,
    clock,
    localDeviceId: device.deviceId,
    currentSyncGroupId: syncGroupId,
    afterCommit: () => void (committed.count += 1),
    log: (event) => void logs.push(event),
  });
  const appDeps = { store, embedder: createFakeEmbedder(), clock, device };
  return {
    deviceId: device.deviceId,
    crypto,
    store,
    clock,
    memory: createMemoryService(appDeps),
    logs,
    committed,
    syncGroupId,
    deps,
    get transport() {
      return connected();
    },
    get sync() {
      return (service ??= createSyncService(deps()));
    },
    restart: (over) => createSyncService(deps(over)),
    async commitDeviceAdd(peer) {
      const structure = {
        type: "device-add/v1" as const,
        key: peer.deviceId,
        kemPublicKey: peer.crypto.device().kemPublicKey,
        name: "peer",
      };
      await commitOps(store, [buildOp(appDeps, structure, null)]);
    },
  };
}

/** The first device of a group: recovery keys, bootstrap ops and registration. */
export async function startGroup(replica: Replica): Promise<void> {
  await draftSyncIdentity(
    { crypto: replica.crypto, store: replica.store, clock: replica.clock, device: { deviceId: replica.deviceId, syncGroupId: replica.syncGroupId() } },
    { deviceName: "test laptop" },
  ).commit();
}

/** What pairing (#36) will do: trust the peer, push that, and hand it the epoch key. */
export async function enroll(host: Replica, peer: Replica): Promise<void> {
  await host.commitDeviceAdd(peer);
  await host.sync.push();
  const epochId = host.crypto.currentEpochId() as string;
  await peer.crypto.unwrapKey(epochId, host.crypto.wrapKey(epochId, peer.crypto.device().kemPublicKey));
  await peer.crypto.adoptGroup(host.crypto.group()!, epochId);
}

export const heads = async (replica: Replica) =>
  (await replica.store.memories.heads({ statuses: ["live", "expired"] }, { limit: 200 })).items.map((m) => ({
    id: m.id,
    text: m.content?.text ?? null,
    pinned: m.pinned,
    status: m.status,
  }));
