import type { DeviceId } from "../op/ids.ts";
import type { HlcString } from "../hlc.ts";
import { sortByOrderKey } from "../op/order.ts";
import type { Op } from "../op/types.ts";
import type { TrustState } from "../trust.ts";

/* The devices of a group, from the DeviceAdd ops the trust replay accepted. Pure. */

export type TrustOpView = Pick<Op, "opId" | "hlc" | "deviceId" | "signerKey" | "structure">;

export interface DeviceEntry {
  readonly deviceId: DeviceId;
  readonly kemPublicKey: string;
  readonly name: string; // from another machine: pass through `printable` before a terminal
  readonly addedAtHlc: HlcString;
  /** The signer of the DeviceAdd: a device, or the recovery key for the first one. */
  readonly addedBy: DeviceId;
  readonly status: "trusted" | "removed";
}

/** In the order the devices were added; a device added again takes the later add. */
export function deviceDirectory(ops: readonly TrustOpView[], trust: TrustState): readonly DeviceEntry[] {
  const ignored = new Set(trust.ignored);
  const trusted = new Set(trust.trusted);
  const entries = new Map<DeviceId, DeviceEntry>();
  for (const op of sortByOrderKey(ops)) {
    const s = op.structure;
    if (s.type !== "device-add/v1" || ignored.has(op.opId)) continue;
    entries.delete(s.key);
    entries.set(s.key, {
      deviceId: s.key,
      kemPublicKey: s.kemPublicKey,
      name: s.name,
      addedAtHlc: op.hlc,
      addedBy: op.signerKey ?? op.deviceId,
      status: trusted.has(s.key) ? "trusted" : "removed",
    });
  }
  return [...entries.values()];
}
