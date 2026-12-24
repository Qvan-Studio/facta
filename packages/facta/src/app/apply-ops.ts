import type { MemoryId, OpId } from "../core/op/ids.ts";
import { isMemoryOp, type Op } from "../core/op/types.ts";
import type { StoreTx } from "../core/ports/index.ts";
import { isComponentOp, reduceComponent, type ComponentState } from "../core/reduce/index.ts";
import { expiredContent, latestHeldMs, type ExpiredContent } from "../core/retention.ts";

export interface ApplyResult {
  readonly inserted: readonly OpId[];
  readonly duplicates: readonly OpId[];
  readonly states: readonly ComponentState[]; // one per re-reduced component
}

export interface RereduceResult extends ApplyResult {
  /** Ops whose expired content this call dropped. */
  readonly dropped: readonly OpId[];
}

/** A dropped part is also deleted on the relay, and explains a relay that already lost it. */
function queueRelayDeletes(tx: StoreTx, entries: readonly { readonly opId: OpId; readonly reasonOpId: OpId }[]): void {
  if (entries.length === 0) return;
  for (const { opId, reasonOpId } of entries) tx.sync.queueRelayDelete(opId, reasonOpId);
  tx.sync.clearContentGone(entries.map((entry) => entry.opId));
}

/** Forgotten and trimmed versions, each with the Forget or Trim that removed its content. */
function removedContent(state: ComponentState): { opId: OpId; reasonOpId: OpId }[] {
  return state.versions.flatMap(({ id, forgottenBy, trimmedBy }) => {
    const reasonOpId = forgottenBy ?? trimmedBy;
    return reasonOpId === null ? [] : [{ opId: id, reasonOpId }];
  });
}

function reduceAndStore(tx: StoreTx, component: readonly Op[]): ComponentState {
  const state = reduceComponent(component);
  state.contentToDrop.forEach((id) => tx.ops.dropBody(id));
  queueRelayDeletes(tx, removedContent(state));
  tx.memories.replaceComponent(state);
  return state;
}

/**
 * Call inside `store.transact`. Gives an op that was applied without content the content it was
 * never sent, and re-reduces its component. False when the store would not take it.
 */
export function restoreBodyInTx(tx: StoreTx, op: Op): boolean {
  if (!tx.ops.restoreBody(op)) return false;
  reduceAndStore(tx, tx.ops.component(op));
  return true;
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

/**
 * Drops what has stayed expired for the grace period; the ops that still held it. A forgotten or
 * trimmed version keeps that removal as the reason for its delete, not the Expire.
 */
function dropExpired(
  tx: StoreTx,
  component: readonly Op[],
  expired: readonly ExpiredContent[],
  removed: ReadonlySet<OpId>,
): OpId[] {
  const held = new Set(component.filter((op) => op.content !== null).map((op) => op.opId));
  for (const { opId } of expired) tx.ops.dropBody(opId);
  const only = expired.filter((entry) => !removed.has(entry.opId));
  queueRelayDeletes(tx, only.map(({ opId, expireOpId }) => ({ opId, reasonOpId: expireOpId })));
  return expired.map((entry) => entry.opId).filter((opId) => held.has(opId));
}

/**
 * The one time-driven deletion, for the prune job only: call inside `store.transact`. Each named
 * component whose Expire has stood 90 days at `nowMs` loses its content and is re-reduced by the
 * same step as an applied op, unless a held op may revive it. No op is written, and nothing else is
 * touched. The caller asks its `LogGate` in the same transaction.
 */
export function rereduceInTx(tx: StoreTx, componentIds: readonly MemoryId[], nowMs: number): RereduceResult {
  const states: ComponentState[] = [];
  const dropped: OpId[] = [];
  const heldMs = latestHeldMs(tx.sync.pending().map((entry) => entry.header.hlc));
  for (const id of componentIds) {
    const component = tx.ops.forComponent(id);
    if (!component.some(isMemoryOp)) continue;
    const state = reduceComponent(component);
    const expired = expiredContent(component, state, nowMs, heldMs);
    const gone = dropExpired(tx, component, expired, new Set(state.contentToDrop));
    if (gone.length === 0) continue;
    dropped.push(...gone);
    states.push(reduceAndStore(tx, tx.ops.forComponent(id)));
  }
  return { inserted: [], duplicates: [], states, dropped };
}
