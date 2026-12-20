import type { HlcString } from "../hlc.ts";
import type { DeviceId, OpId } from "./ids.ts";

export interface OrderKeyed {
  readonly hlc: HlcString;
  readonly deviceId: DeviceId;
  readonly opId: OpId;
}

function compareStrings(a: string, b: string): -1 | 0 | 1 {
  // `<` and `>` compare UTF-16 code units. localeCompare is locale-dependent: never use it here.
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Total order `(hlc, deviceId, opId)`. The order key uses the author, never the signer. */
export function compareOrderKey(a: OrderKeyed, b: OrderKeyed): -1 | 0 | 1 {
  return compareStrings(a.hlc, b.hlc) || compareStrings(a.deviceId, b.deviceId) || compareStrings(a.opId, b.opId);
}

export function sortByOrderKey<T extends OrderKeyed>(items: readonly T[]): T[] {
  return [...items].sort(compareOrderKey);
}

export function maxByOrderKey<T extends OrderKeyed>(items: readonly T[]): T | undefined {
  let max: T | undefined;
  for (const item of items) {
    if (max === undefined || compareOrderKey(item, max) > 0) max = item;
  }
  return max;
}
