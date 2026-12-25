import type { Clock, Crypto, Store, Transport } from "../core/ports/index.ts";
import type { SyncDeps } from "./sync/types.ts";

/*
 * What `device reset`, `recovery restore` and `recovery rotate` build their sync services from.
 * These commands change the device's key or group while they run, so nothing here holds an identity
 * read at start: a service is built for the id it is to act as, after any key change.
 */

export interface SyncParts {
  readonly relayUrl: string;
  readonly store: Store;
  readonly crypto: Crypto;
  readonly clock: Clock;
  /** Signed by this device's key as it is when this is called. */
  connect(syncGroupId: string): Transport;
  readonly log: SyncDeps["log"];
}

export function syncDepsFor(
  parts: SyncParts,
  how: { readonly deviceId: string; readonly syncGroupId: string; readonly transport?: Transport },
): SyncDeps {
  const { relayUrl, store, crypto, clock, log } = parts;
  return {
    store,
    transport: how.transport ?? parts.connect(how.syncGroupId),
    relayOrigin: relayUrl,
    crypto,
    clock,
    localDeviceId: how.deviceId,
    currentSyncGroupId: () => how.syncGroupId,
    // What these commands pull is embedded when the daemon next starts.
    afterCommit: () => undefined,
    log,
  };
}
