import { removeDevices } from "../../../src/app/device-remove.ts";
import { restoreGroup, type RestoreUi } from "../../../src/app/recovery-restore.ts";
import { draftSyncIdentity } from "../../../src/app/sync-identity.ts";
import { createSyncService } from "../../../src/app/sync/index.ts";
import { syncDepsFor, type SyncParts } from "../../../src/app/sync-parts.ts";
import type { Transport } from "../../../src/core/ports/index.ts";
import { memoryOf } from "../../app/command-parts.ts";
import { CTX, enroll, makeReplica, RELAY, SCOPE, type Connect, type Replica } from "../../app/sync/replica.ts";
import { httpTransport } from "../../support/relay.ts";

/* Replicas on a real relay, and the device commands run for them. */

export const connectTo =
  (url: string): Connect =>
  ({ deviceId, syncGroupId, crypto }) =>
    httpTransport({ baseUrl: url, syncGroupId, deviceId, sign: (message) => crypto.sign(message) });

export interface Over {
  readonly url: string;
  /** Changes every transport these parts connect. */
  readonly spy?: (real: Transport) => Transport;
}

/** The device commands' view of a replica, under whatever id its key file has when asked. */
export const partsOver = (on: Replica, { url, spy = (real) => real }: Over): SyncParts => ({
  relayUrl: RELAY,
  store: on.store,
  crypto: on.crypto,
  clock: on.clock,
  connect: (syncGroupId) =>
    spy(connectTo(url)({ deviceId: on.crypto.device().deviceId, syncGroupId, crypto: on.crypto })),
  log: (event) => void on.logs.push(event),
});

export const serviceOver = (on: Replica, over: Over) =>
  createSyncService(
    syncDepsFor(partsOver(on, over), { deviceId: on.crypto.device().deviceId, syncGroupId: on.syncGroupId() }),
  );

/** A group of `size` devices that have all synced, and the first one's recovery phrase. */
export async function realGroup(url: string, tempDir: () => Promise<string>, size: number) {
  const replica = async (): Promise<Replica> => makeReplica(await tempDir(), connectTo(url), Date.now());
  const first = await replica();
  const device = { deviceId: first.deviceId, syncGroupId: first.syncGroupId() };
  const draft = draftSyncIdentity(
    { crypto: first.crypto, store: first.store, clock: first.clock, device },
    { deviceName: "laptop" },
  );
  await draft.commit();
  await first.sync.registerGroup();
  const others: Replica[] = [];
  for (let i = 1; i < size; i++) {
    const peer = await replica();
    await enroll(first, peer);
    others.push(peer);
  }
  for (const on of [first, ...others, first]) await on.sync.syncOnce();
  return { devices: [first, ...others], phrase: draft.phrase, replica };
}

export const remember = async (on: Replica, text: string): Promise<string> =>
  (await memoryOf(on).remember(CTX, { text, scope: SCOPE, source: "manual" })).id;

export const textsOn = async (on: Replica) =>
  (await on.store.memories.heads({}, { limit: 50 })).items.map((m) => m.content?.text).sort();

export const removalDeps = (from: Replica, over: Over | null) => ({
  store: from.store,
  crypto: from.crypto,
  clock: from.clock,
  deviceId: from.crypto.device().deviceId,
  syncGroupId: from.syncGroupId(),
  log: () => undefined,
  sync: over === null ? null : serviceOver(from, over),
});

export const remove = (from: Replica, gone: string, over: Over | null) =>
  removeDevices(removalDeps(from, over), [gone]);

const keepOthers: RestoreUi = {
  confirmDiscard: async () => true,
  confirmRemoval: async () => false,
  write: () => undefined,
};

export async function restore(on: Replica, phrase: string, over: Over) {
  const session = on.crypto.recovery.open(phrase);
  try {
    const deps = { ...partsOver(on, over), saveRelay: async () => undefined };
    return await restoreGroup(deps, keepOthers, { session, group: null, deviceName: "new laptop" });
  } finally {
    session.dispose();
  }
}
