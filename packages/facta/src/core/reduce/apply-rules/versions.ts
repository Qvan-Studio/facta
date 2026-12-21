import type { MemoryId } from "../../op/ids.ts";
import { isMemoryOp, type MemoryStructure, type Op } from "../../op/types.ts";
import type { IgnoredOp } from "../state.ts";

export type MemoryOp = Op<MemoryStructure>;

export interface CreatedVersions {
  readonly byId: ReadonlyMap<MemoryId, MemoryOp>;
  /** Creating ops, order-key asc (the input order). */
  readonly order: readonly MemoryOp[];
  /** Position of each version in `order`: a higher rank is a higher order key. */
  readonly rank: ReadonlyMap<MemoryId, number>;
  readonly ignored: readonly IgnoredOp[];
}

export function prevOf(op: MemoryOp): MemoryId | null {
  return op.structure.type === "revise/v1" ? op.structure.prev : null;
}

/** Step 1. Every Remember creates a version; a Revise does when its prev is a created version
 *  (transitively, whatever the keys: a Revise may have a lower key than its prev under skew). */
export function createVersions(ops: readonly Op[]): CreatedVersions {
  const memoryOps = ops.filter(isMemoryOp);
  const byId = new Map<MemoryId, MemoryOp>();
  let pending: MemoryOp[] = [];
  for (const op of memoryOps) {
    if (prevOf(op) === null) byId.set(op.opId, op);
    else pending.push(op);
  }
  for (let progressed = true; progressed && pending.length > 0; ) {
    const waiting = pending.filter((op) => !byId.has(prevOf(op)!));
    progressed = waiting.length < pending.length;
    for (const op of pending) if (byId.has(prevOf(op)!)) byId.set(op.opId, op);
    pending = waiting;
  }
  const order = memoryOps.filter((op) => byId.has(op.opId));
  const rank = new Map(order.map((op, i) => [op.opId, i]));
  const ignored = pending.map((op): IgnoredOp => ({ opId: op.opId, reason: "unknown-target" }));
  return { byId, order, rank, ignored };
}
