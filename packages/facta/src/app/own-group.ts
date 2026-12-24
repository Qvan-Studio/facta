import { PairingRefusedError, type PairingDeps } from "./pairing-channel.ts";
import { clearRegisteredOrigin } from "./sync/relay-origin.ts";

/*
 * This device's own group that no relay has: what `facta join` and `facta recovery restore` give up,
 * once the user agreed, before they take another one.
 */

export const ALREADY_IN_GROUP = "This device already belongs to a sync group.";
export const DISCARD_OWN_GROUP =
  "This device has its own sync group that no relay knows. Discard it, with its recovery phrase, and join?";

type Deps = Pick<PairingDeps, "crypto" | "store">;

/** Throws once the relay has, or a registration has begun to give it, this device's own group. */
export async function requireUnregistered(deps: Deps): Promise<void> {
  const bootstrap = deps.crypto.pendingBootstrap();
  if (bootstrap === null) throw new PairingRefusedError(ALREADY_IN_GROUP);
  // A registration that was cut short: the relay already has the group.
  for (const { header } of bootstrap.ops) {
    if ((await deps.store.sync.envelope(header.opId)) !== undefined) throw new PairingRefusedError(ALREADY_IN_GROUP);
  }
}

/** The bootstrap ops first: cut off in between, the daemon restores them from the key file. */
export async function discardOwnGroup(deps: Deps): Promise<void> {
  const bootstrap = deps.crypto.pendingBootstrap();
  if (bootstrap === null) throw new PairingRefusedError(ALREADY_IN_GROUP); // registered meanwhile
  await deps.store.transact((tx) => {
    tx.ops.discardUnpushed(bootstrap.ops.map((op) => op.header.opId));
    clearRegisteredOrigin(tx);
  });
  await deps.crypto.abandonUnregisteredGroup();
}
