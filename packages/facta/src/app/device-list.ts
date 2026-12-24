import type { Crypto, Store } from "../core/ports/index.ts";
import { reduceGroup } from "../core/reduce/reduce-group.ts";
import { deviceDirectory, type DeviceEntry } from "../core/trust/directory.ts";

export interface DeviceRow extends DeviceEntry {
  readonly current: boolean;
  /** Null when the adder is no listed device: the recovery key added the first one. */
  readonly addedByName: string | null;
}

/** Every device this replica knows of, in the order they were added; [] without a group. */
export async function listDevices(deps: {
  readonly store: Store;
  readonly crypto: Crypto;
}): Promise<readonly DeviceRow[]> {
  const group = deps.crypto.group();
  if (group === null) return [];
  const ops = await deps.store.ops.groupOps();
  const entries = deviceDirectory(ops, reduceGroup(ops, group.recovery.signPublicKey).trust);
  const names = new Map(entries.map((entry) => [entry.deviceId, entry.name]));
  const me = deps.crypto.device().deviceId;
  return entries.map((entry) => ({
    ...entry,
    current: entry.deviceId === me,
    addedByName: names.get(entry.addedBy) ?? null,
  }));
}
