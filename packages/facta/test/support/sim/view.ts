import type { DeviceId, OpId } from "../../../src/core/op/ids.ts";
import { compareOrderKey, sortByOrderKey } from "../../../src/core/op/order.ts";
import { isGroupOp, type Op } from "../../../src/core/op/types.ts";
import {
  partitionComponents,
  reduceComponent,
  reduceGroup,
  type ComponentState,
  type GroupState,
} from "../../../src/core/reduce/index.ts";
import type { HoldReason } from "../../../src/core/sync/hold.ts";
import type { SimReplica } from "./replica.ts";

/** What two replicas must agree on: reduced states plus the pending queue (ids and reasons). */
export interface ReplicaView {
  readonly components: readonly ComponentState[]; // sorted by the order key of the componentId's op
  readonly group: GroupState;
  readonly pending: readonly { readonly opId: OpId; readonly reason: HoldReason["kind"] }[]; // opId asc
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function toView(replica: SimReplica): ReplicaView {
  const applied = replica.applied();
  const keyOf = (state: ComponentState): Op => {
    const op = applied.get(state.componentId);
    if (op === undefined) throw new Error(`componentId ${state.componentId} is not an applied op`);
    return op;
  };
  const components = [...replica.components().values()].sort((a, b) => compareOrderKey(keyOf(a), keyOf(b)));
  const pending = [...replica.pending().values()]
    .map((entry) => ({ opId: entry.op.opId, reason: entry.reason.kind }))
    .sort((a, b) => compareIds(a.opId, b.opId));
  return { components, group: replica.group(), pending };
}

/** Batch reduction of a whole op set: what every replica must equal. */
export function referenceView(
  applied: readonly Op[],
  pending: ReplicaView["pending"],
  recoveryKey: DeviceId,
): ReplicaView {
  return {
    components: partitionComponents(applied).map((ops) => reduceComponent(ops)),
    group: reduceGroup(sortByOrderKey(applied.filter(isGroupOp)), recoveryKey),
    pending,
  };
}
