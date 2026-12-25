import { decodeHlc, isAheadOfLocal } from "../hlc.ts";
import { compareOrderKey, sortByOrderKey, type OrderKeyed } from "../op/order.ts";
import type { Op } from "../op/types.ts";
import { buildTrustedDevices, type TrustState } from "../trust.ts";

/*
 * Which epoch new ops are sealed with (docs/design.md, "Devices and keys"). Pure: the caller
 * says which epochs this device holds.
 */

export interface KeyEpochView extends OrderKeyed {
  readonly epochId: string;
  /** Every key that may be able to open the epoch: recipients of any accepted KeyEpoch naming it,
   *  plus the subject of every accepted DeviceAdd that sorts after its introduction (pairing hands
   *  over all epochs), and, when the replay ignores the earliest KeyEpoch naming it, that one's
   *  author and recipients: a removed device made the epoch. For `needsRekey` only: it does not show that such a device has the key, so it
   *  is no reason not to wrap it to one. Sorted, unique and the same on every view of one epoch. */
  readonly holders: readonly string[];
}

function holdersByEpoch(accepted: readonly Op[]): ReadonlyMap<string, readonly string[]> {
  const holders = new Map<string, Set<string>>();
  for (const { structure } of sortByOrderKey(accepted)) {
    if (structure.type === "key-epoch/v1") {
      const recipients = structure.wrappedKeys.map((wrap) => wrap.recipient);
      holders.set(structure.epochId, new Set([...(holders.get(structure.epochId) ?? []), ...recipients]));
    } else if (structure.type === "device-add/v1") {
      for (const [epochId, keys] of holders) holders.set(epochId, new Set([...keys, structure.key]));
    }
  }
  return new Map([...holders].map(([epochId, keys]) => [epochId, [...keys].sort()]));
}

/**
 * Author and recipients of the earliest KeyEpoch naming an epoch, when the replay ignored it. Only
 * the earliest: counting every ignored one would let a removed device cause re-key after re-key.
 */
function ignoredMakers(ops: readonly Op[], ignored: ReadonlySet<string>): ReadonlyMap<string, readonly string[]> {
  const seen = new Set<string>();
  const makers = new Map<string, readonly string[]>();
  for (const { opId, deviceId, structure } of sortByOrderKey(ops)) {
    if (structure.type !== "key-epoch/v1" || seen.has(structure.epochId)) continue;
    seen.add(structure.epochId);
    if (ignored.has(opId)) makers.set(structure.epochId, [deviceId, ...structure.wrappedKeys.map((wrap) => wrap.recipient)]);
  }
  return makers;
}

/** The KeyEpoch ops the trust replay accepted. */
export function keyEpochViews(ops: readonly Op[], trust: TrustState): KeyEpochView[] {
  const ignored = new Set(trust.ignored);
  const accepted = ops.filter((op) => !ignored.has(op.opId));
  const holders = holdersByEpoch(accepted);
  const makers = ignoredMakers(ops, ignored);
  return accepted.flatMap(({ opId, hlc, deviceId, structure }) => {
    if (structure.type !== "key-epoch/v1") return [];
    const { epochId } = structure;
    const all = new Set([...(holders.get(epochId) ?? []), ...(makers.get(epochId) ?? [])]);
    return [{ opId, hlc, deviceId, epochId, holders: [...all].sort() }];
  });
}

/** Some holder is neither a trusted device nor the current recovery key. False for an unknown epoch. */
export function needsRekey(epochId: string, views: readonly KeyEpochView[], trust: TrustState): boolean {
  const allowed = new Set([...trust.trusted, trust.recoveryKey]);
  return views.find((view) => view.epochId === epochId)?.holders.some((holder) => !allowed.has(holder)) ?? false;
}

/**
 * An accepted KeyEpoch is dated beyond the drift cap. This device's clock never takes such a stamp,
 * so an epoch made now would not be the last one introduced and the next intake would leave it.
 * `leaving`: authors being removed, whose epochs the removal stamped now will ignore.
 */
export function epochDatedAhead(
  views: readonly KeyEpochView[],
  wallMs: number,
  leaving: readonly string[] = [],
): boolean {
  return views.some((view) => !leaving.includes(view.deviceId) && isAheadOfLocal(decodeHlc(view.hlc), wallMs));
}

/**
 * A KeyEpoch that `self` stamped now would be ignored, or would not stay current: an accepted one is
 * dated ahead, or `self` is trusted only by a DeviceAdd that is.
 */
export function newEpochWouldNotCount(
  ops: readonly Op[],
  genesisKey: string,
  self: string,
  wallMs: number,
  leaving: readonly string[] = [],
): boolean {
  const trust = buildTrustedDevices(ops, genesisKey);
  if (epochDatedAhead(keyEpochViews(ops, trust), wallMs, leaving)) return true;
  const soFar = ops.filter((op) => !isAheadOfLocal(decodeHlc(op.hlc), wallMs));
  return trust.trusted.includes(self) && !buildTrustedDevices(soFar, genesisKey).trusted.includes(self);
}

/**
 * The epoch to seal the op at `entry` of `self` with: `current`, unless a KeyEpoch of `self` that
 * introduces it is ordered after the op. That one has not left yet, and may never leave: the relay
 * may refuse it, and nobody else could then open the op.
 */
export function sealingEpoch(
  keyEpochs: readonly KeyEpochView[],
  self: string,
  entry: OrderKeyed,
  current: string,
  canOpen: (epochId: string) => boolean,
): string {
  const waiting = (view: KeyEpochView): boolean => view.deviceId === self && compareOrderKey(view, entry) > 0;
  const introducer = sortByOrderKey(keyEpochs).find((view) => view.epochId === current);
  if (introducer === undefined || !waiting(introducer)) return current;
  return currentEpoch(keyEpochs.filter((view) => !waiting(view)), canOpen) ?? current;
}

/**
 * The epoch introduced last among those this device can open. An epoch is introduced by the
 * first KeyEpoch that names it: a later one wrapping it again never changes the answer. Takes
 * authorized ops only (`keyEpochViews`).
 */
export function currentEpoch(keyEpochs: readonly KeyEpochView[], canOpen: (epochId: string) => boolean): string | null {
  const introduced = new Set<string>();
  let current: string | null = null;
  for (const { epochId } of sortByOrderKey(keyEpochs)) {
    if (introduced.has(epochId)) continue;
    introduced.add(epochId);
    if (canOpen(epochId)) current = epochId;
  }
  return current;
}
