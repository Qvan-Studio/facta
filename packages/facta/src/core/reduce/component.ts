import type { MemoryId, OpId } from "../op/ids.ts";
import { compareOrderKey, sortByOrderKey } from "../op/order.ts";
import { isGroupOp, isMemoryOp, type Op } from "../op/types.ts";

/** Memory ids an op creates or names. Group ops belong to no component and return []. */
export function opRefs(op: Op): readonly MemoryId[] {
  const s = op.structure;
  switch (s.type) {
    case "remember/v1":
      return [op.opId];
    case "revise/v1":
      return [op.opId, s.prev];
    case "supersede/v1":
      return [s.old, s.new];
    case "forget/v1":
      return [s.target, ...s.versions];
    case "pin/v1":
    case "touch/v1":
    case "expire/v1":
      return [s.chain];
    case "trim/v1":
      return [s.version];
    case "group-setting/v1":
    case "device-add/v1":
    case "device-remove/v1":
    case "key-epoch/v1":
    case "recovery-rotate/v1":
      return [];
  }
}

/** Ids that must already be applied before the op can be: opRefs minus the id it creates. */
export function opDependencies(op: Op): readonly MemoryId[] {
  return isMemoryOp(op) ? opRefs(op).filter((id) => id !== op.opId) : opRefs(op);
}

export function isComponentOp(op: Op): boolean {
  return !isGroupOp(op);
}

function indexByRef(all: readonly Op[]): Map<MemoryId, Op[]> {
  const byRef = new Map<MemoryId, Op[]>();
  for (const op of all) {
    if (!isComponentOp(op)) continue;
    for (const ref of opRefs(op)) {
      const list = byRef.get(ref);
      if (list === undefined) byRef.set(ref, [op]);
      else list.push(op);
    }
  }
  return byRef;
}

function closure(seed: Op, byRef: ReadonlyMap<MemoryId, readonly Op[]>): Op[] {
  const seen = new Map<OpId, Op>([[seed.opId, seed]]);
  const queue: Op[] = [seed];
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    for (const ref of opRefs(next)) {
      for (const op of byRef.get(ref) ?? []) {
        if (seen.has(op.opId)) continue;
        seen.set(op.opId, op);
        queue.push(op);
      }
    }
  }
  return sortByOrderKey([...seen.values()]);
}

/** Closure of `seed` over shared opRefs within `all`; sorted by order key. The seed is always
 *  included (it may not be in `all` yet). A group op has no component: returns []. */
export function componentOf(seed: Op, all: readonly Op[]): Op[] {
  return isComponentOp(seed) ? closure(seed, indexByRef(all)) : [];
}

/** All component ops of `ops` grouped by component, each group sorted by order key. Groups are
 *  ordered by their lowest-key Remember/Revise (a group with none sorts last, by its first op).
 *  Group ops are skipped. */
export function partitionComponents(ops: readonly Op[]): Op[][] {
  const sorted = sortByOrderKey(ops.filter(isComponentOp));
  const byRef = indexByRef(sorted);
  const visited = new Set<OpId>();
  const groups: Op[][] = [];
  for (const op of sorted) {
    if (visited.has(op.opId)) continue;
    const group = closure(op, byRef);
    for (const member of group) visited.add(member.opId);
    groups.push(group);
  }
  const anchor = (group: readonly Op[]): Op | undefined => group.find(isMemoryOp);
  return groups.sort((a, b) => {
    const [x, y] = [anchor(a), anchor(b)];
    if (x !== undefined && y !== undefined) return compareOrderKey(x, y);
    if (x !== undefined) return -1;
    if (y !== undefined) return 1;
    return compareOrderKey(a[0]!, b[0]!);
  });
}
