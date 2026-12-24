import { pendingChanges } from "../app/trust-ops.ts";
import type { Crypto, Store } from "../core/ports/index.ts";
import { reduceGroup } from "../core/reduce/reduce-group.ts";

/*
 * A RecoveryRotate held for its body (docs/design.md, "Devices and keys"): the relay takes the new
 * phrase from the header on, and this device does not have the key to wrap to until the body arrives.
 * So it wraps new epochs to no recovery key, and stays so if the rotating device never comes back.
 */

const ROTATION_HELD_MESSAGE =
  "A new recovery phrase set on another device has not fully arrived: what this device writes now cannot " +
  'be recovered with a phrase. If that device is not coming back, run "facta recovery rotate" here.';

/** The notice, while a held rotation is what takes this device's recovery key out of use. */
export async function rotationNotice(store: Store, crypto: Crypto): Promise<string | undefined> {
  const group = crypto.group();
  if (group === null) return undefined;
  const pending = await store.sync.pending();
  if (!pending.some((entry) => entry.header.trustType === "recovery-rotate")) return undefined;
  const genesisKey = group.recovery.signPublicKey;
  const ops = await store.ops.groupOps();
  const { leaving } = await pendingChanges(store, ops, genesisKey);
  return leaving.has(reduceGroup(ops, genesisKey).trust.recoveryKey) ? ROTATION_HELD_MESSAGE : undefined;
}
