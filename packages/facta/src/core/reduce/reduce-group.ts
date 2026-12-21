import type { DeviceId, OpId } from "../op/ids.ts";
import { sortByOrderKey } from "../op/order.ts";
import { DEFAULT_HISTORY_RETENTION, type HistoryRetention, type Op } from "../op/types.ts";
import { buildTrustedDevices, type TrustState } from "../trust.ts";

export interface GroupState {
  readonly history: { readonly value: HistoryRetention; readonly opId: OpId } | null;
  readonly epochs: readonly { readonly epochId: OpId; readonly opId: OpId }[]; // accepted, key order
  readonly deviceNames: Readonly<Record<DeviceId, string>>; // from accepted DeviceAdd.name, last wins
  readonly trust: TrustState;
}

/** The state of the group ops: a pure function of the op set. Group ops (isGroupOp) only; the
 *  input is sorted by order key here, so any permutation gives an equal result. */
export function reduceGroup(groupOps: readonly Op[], genesisRecoveryKey: DeviceId): GroupState {
  const ops = sortByOrderKey(groupOps);
  const trust = buildTrustedDevices(ops, genesisRecoveryKey);
  const ignored = new Set(trust.ignored);
  const accepted = ops.filter((op) => !ignored.has(op.opId));

  let history: GroupState["history"] = null;
  const epochs: { epochId: OpId; opId: OpId }[] = [];
  const names = new Map<DeviceId, string>();
  for (const op of accepted) {
    const s = op.structure;
    if (s.type === "group-setting/v1") history = { value: s.value, opId: op.opId };
    else if (s.type === "key-epoch/v1") epochs.push({ epochId: s.epochId, opId: op.opId });
    else if (s.type === "device-add/v1") names.set(s.key, s.name);
  }
  const deviceNames = Object.fromEntries([...names].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { history, epochs, deviceNames, trust };
}

/** history?.value ?? DEFAULT_HISTORY_RETENTION ('keep'). */
export function historyRetention(group: GroupState): HistoryRetention {
  return group.history?.value ?? DEFAULT_HISTORY_RETENTION;
}
