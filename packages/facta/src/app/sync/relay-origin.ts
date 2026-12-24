import type { Store, StoreTx } from "../../core/ports/index.ts";

/*
 * The relay this device's sync group is registered on. One group, one relay: every request of the
 * sync service is refused for another origin, whatever config.json says by then. A group from
 * before this was stored has no origin until a relay has answered for it (register-group.ts).
 */

const KEY = "relayOrigin";

export async function registeredOrigin(store: Store): Promise<string | undefined> {
  return (await store.sync.getValue(KEY)) || undefined;
}

/** For whoever registers the group or joins it (`facta join`, #36), once the relay has it. */
export async function saveRegisteredOrigin(store: Store, origin: string): Promise<void> {
  await store.transact((tx) => tx.sync.setValue(KEY, origin));
}

/** The group the origin was stored for is given up (`facta join`). */
export function clearRegisteredOrigin(tx: StoreTx): void {
  tx.sync.setValue(KEY, "");
}

export class RelayChangeError extends Error {
  constructor(registered: string) {
    super(`changing relays is not supported yet: this sync group is registered on ${registered}`);
    this.name = "RelayChangeError";
  }
}

/** The refusal of `origin`, or null when the group is registered there or nowhere known. */
export async function relayChange(store: Store, origin: string): Promise<RelayChangeError | null> {
  const registered = await registeredOrigin(store);
  return registered === undefined || registered === origin ? null : new RelayChangeError(registered);
}
