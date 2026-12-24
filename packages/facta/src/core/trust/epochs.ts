import { sortByOrderKey, type OrderKeyed } from "../op/order.ts";
import type { Op } from "../op/types.ts";
import type { TrustState } from "../trust.ts";

/*
 * Which epoch new ops are sealed with (docs/design.md, "Devices and keys"). Pure: the caller
 * says which epochs this device holds.
 */

export interface KeyEpochView extends OrderKeyed {
  readonly epochId: string;
}

/** The KeyEpoch ops the trust replay accepted. */
export function keyEpochViews(ops: readonly Op[], trust: TrustState): KeyEpochView[] {
  const ignored = new Set(trust.ignored);
  return ops.flatMap(({ opId, hlc, deviceId, structure }) =>
    structure.type === "key-epoch/v1" && !ignored.has(opId) ? [{ opId, hlc, deviceId, epochId: structure.epochId }] : [],
  );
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
