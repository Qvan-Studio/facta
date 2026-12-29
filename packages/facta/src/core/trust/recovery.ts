import { sortByOrderKey } from "../op/order.ts";
import { opSigner, type Op } from "../op/types.ts";
import type { RecoveryPublicKeys } from "../ports/crypto.ts";
import type { TrustState } from "../trust.ts";

/* The recovery keys and what they can open, from the accepted ops (docs/design.md, "Devices and keys"). Pure. */

function acceptedInOrder(ops: readonly Op[], trust: TrustState): readonly Op[] {
  const ignored = new Set(trust.ignored);
  return sortByOrderKey(ops.filter((op) => !ignored.has(op.opId)));
}

/** The last accepted RecoveryRotate's keys, else `given` (genesis, grant or phrase). */
export function currentRecovery(ops: readonly Op[], trust: TrustState, given: RecoveryPublicKeys): RecoveryPublicKeys {
  let current = given;
  for (const { structure } of acceptedInOrder(ops, trust)) {
    if (structure.type !== "recovery-rotate/v1") continue;
    current = { signPublicKey: structure.signPublicKey, kemPublicKey: structure.kemPublicKey };
  }
  return current;
}

/** Accepted epochs, in introduction order, each with the recipients of its accepted wraps. */
export function recipientsByEpoch(ops: readonly Op[], trust: TrustState): ReadonlyMap<string, ReadonlySet<string>> {
  const epochs = new Map<string, Set<string>>();
  for (const { structure } of acceptedInOrder(ops, trust)) {
    if (structure.type !== "key-epoch/v1") continue;
    const recipients = structure.wrappedKeys.map((wrap) => wrap.recipient);
    epochs.set(structure.epochId, new Set([...(epochs.get(structure.epochId) ?? []), ...recipients]));
  }
  return epochs;
}

/**
 * Epochs a stored KeyEpoch names and no accepted one by a signer that stays does, in introduction
 * order: a removal that arrived late made the replay ignore them, after other devices may have
 * sealed with them. `leaving`: signers whose removal is known from a header only. A device that
 * restores goes by the headers, so it would ignore what they alone announced.
 */
export function orphanedEpochs(
  ops: readonly Op[],
  trust: TrustState,
  leaving: ReadonlySet<string> = new Set(),
): readonly string[] {
  const staying = acceptedInOrder(ops, trust).filter((op) => !leaving.has(opSigner(op)));
  const kept = new Set(staying.flatMap((op) => (op.structure.type === "key-epoch/v1" ? [op.structure.epochId] : [])));
  const named = sortByOrderKey(ops).flatMap((op) =>
    op.structure.type === "key-epoch/v1" && !kept.has(op.structure.epochId) ? [op.structure.epochId] : [],
  );
  return [...new Set(named)];
}

/** Accepted epochs with no accepted wrap to `recoveryKey`, in introduction order. */
export function epochsWithoutWrap(ops: readonly Op[], trust: TrustState, recoveryKey: string): readonly string[] {
  return [...recipientsByEpoch(ops, trust)].flatMap(([epochId, to]) => (to.has(recoveryKey) ? [] : [epochId]));
}

/**
 * Epochs with an accepted KeyEpoch under `before` and none under `after`, in introduction order. A
 * removed device whose clock ran ahead may have dated one after its own removal: whoever emits the
 * DeviceRemove wraps these again, or a later recovery would not find their keys.
 */
export function epochsDropped(ops: readonly Op[], before: TrustState, after: TrustState): readonly string[] {
  const kept = recipientsByEpoch(ops, after);
  return [...recipientsByEpoch(ops, before).keys()].filter((epochId) => !kept.has(epochId));
}

/**
 * What whoever emits a DeviceRemove wraps again: the epochs the removal drops, and those whose wrap
 * to the current recovery key it takes away while an accepted repair wrap keeps the epoch itself.
 */
export function epochsToRewrap(ops: readonly Op[], before: TrustState, after: TrustState): readonly string[] {
  return [...new Set([...epochsDropped(ops, before, after), ...epochsWithoutWrap(ops, after, after.recoveryKey)])];
}
