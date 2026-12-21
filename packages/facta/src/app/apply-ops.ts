import type { OpId } from "../core/op/ids.ts";
import { isMemoryOp, type Op } from "../core/op/types.ts";
import type { StoreTx } from "../core/ports/index.ts";
import { isComponentOp, reduceComponent, type ComponentState } from "../core/reduce/index.ts";

export interface ApplyResult {
  readonly inserted: readonly OpId[];
  readonly duplicates: readonly OpId[];
  readonly states: readonly ComponentState[]; // one per re-reduced component
}

function reduceAndStore(tx: StoreTx, component: readonly Op[]): ComponentState {
  const state = reduceComponent(component);
  state.contentToDrop.forEach((id) => tx.ops.dropBody(id));
  tx.memories.replaceComponent(state);
  return state;
}

/**
 * Call inside `store.transact`. Handles one or many ops: appends all of them, then re-reduces
 * each affected component once. This is the one path for early, late and remote ops
 * (docs/design.md, "Write path"); nothing else writes memory rows. Group ops are appended only
 * (their state is #8's reduceGroup over `Store.ops.groupOps()`). A component with no
 * Remember/Revise yet (an early Pin or Touch) is appended only; it is reduced when its creating
 * op arrives, because `component` follows shared memory ids. Duplicates trigger no re-reduce.
 */
export function applyOpsInTx(tx: StoreTx, ops: readonly Op[]): ApplyResult {
  const inserted: Op[] = [];
  const duplicates: OpId[] = [];
  for (const op of ops) {
    if (tx.ops.append(op) === "inserted") inserted.push(op);
    else duplicates.push(op.opId);
  }

  const covered = new Set<OpId>();
  const states: ComponentState[] = [];
  for (const op of inserted) {
    if (!isComponentOp(op) || covered.has(op.opId)) continue;
    const component = tx.ops.component(op);
    component.forEach((member) => covered.add(member.opId));
    if (!component.some(isMemoryOp)) continue;
    states.push(reduceAndStore(tx, component));
  }
  return { inserted: inserted.map((op) => op.opId), duplicates, states };
}
