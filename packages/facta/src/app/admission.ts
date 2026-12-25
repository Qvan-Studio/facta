import type { Op } from "../core/op/types.ts";
import type { Crypto, Store } from "../core/ports/index.ts";
import { reduceGroup } from "../core/reduce/reduce-group.ts";

/*
 * Pairing's last check (docs/design.md, "Pairing", step 9): the group's log shows that a trusted
 * device added this one. The joiner makes it after its first pull, and the daemon after later
 * pulls while a join still waits for it.
 */

/** What a failed check says, in `facta join` and in the sync commands after it. */
export const NOT_ADMITTED =
  "The group's log does not show that this device was added by a trusted device. " +
  'Sync stays paused and nothing is pushed; "facta sync" checks again.';

/** How to leave the pause of a join that did not finish, for someone who gives up on joining. */
export const GIVE_UP_JOIN =
  'If you do not want to join after all: in config.json in the Facta home, set "sync.mode" to the value of ' +
  '"sync.pendingJoin.resume", remove "sync.pendingJoin", and put "relay" back as it was (remove it if there ' +
  'was none). A device the other one already added stays in its list: remove it there with "facta device remove".';

export interface Admission {
  readonly deviceAddOpId: string;
  readonly deviceId: string;
}

/**
 * The named DeviceAdd adds this device, the core's replay accepted it, and the device is trusted
 * now. A signer removed or reset between the add and this check does not undo the add.
 */
export function admitted(groupOps: readonly Op[], recoveryKey: string, { deviceAddOpId, deviceId }: Admission): boolean {
  const add = groupOps.find((op) => op.opId === deviceAddOpId);
  if (add === undefined || add.structure.type !== "device-add/v1" || add.structure.key !== deviceId) return false;
  const { trust } = reduceGroup(groupOps, recoveryKey);
  return !trust.ignored.includes(add.opId) && trust.trusted.includes(deviceId);
}

/** `admitted`, for the group this device holds now; false while it holds none. */
export async function isAdmitted(
  { store, crypto }: { readonly store: Store; readonly crypto: Crypto },
  admission: Admission,
): Promise<boolean> {
  const group = crypto.group();
  if (group === null || crypto.pendingBootstrap() !== null) return false;
  return admitted(await store.ops.groupOps(), group.recovery.signPublicKey, admission);
}
