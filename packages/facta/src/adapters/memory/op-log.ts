import type { DeviceId, MemoryId, OpId } from "../../core/op/ids.ts";
import { compareOrderKey, sortByOrderKey } from "../../core/op/order.ts";
import { isGroupOp, isMemoryOp, type Frontier, type HistoryRetention, type Op } from "../../core/op/types.ts";
import type { OpLogHeader, OpPage, OpReads, SettingsReads, StoreTx } from "../../core/ports/index.ts";
import { isComponentOp, opRefs } from "../../core/reduce/index.ts";
import { requireInRange, SINCE_LIMIT } from "./cursor.ts";
import { attempt, type Tables } from "./tables.ts";

function opOf(t: Tables, id: OpId): Op | undefined {
  return t.ops.get(id)?.op;
}

/** Inserts into the (private) draft. */
function appendOp(t: Tables, op: Op): "inserted" | "duplicate" {
  if (t.ops.has(op.opId)) return "duplicate";
  t.ops.set(op.opId, { op, contentDropped: isMemoryOp(op) && op.content === null });
  if (!isComponentOp(op)) return "inserted";
  for (const ref of opRefs(op)) {
    const ids = t.refs.get(ref);
    if (ids === undefined) t.refs.set(ref, new Set([op.opId]));
    else ids.add(op.opId);
  }
  return "inserted";
}

function dropBody(t: Tables, opId: OpId): void {
  const stored = t.ops.get(opId);
  if (stored === undefined || !isMemoryOp(stored.op)) return;
  t.ops.set(opId, { op: { ...stored.op, content: null }, contentDropped: true, dropped: true });
  const envelope = t.sync.envelopes.get(opId);
  if (envelope !== undefined) t.sync.envelopes.set(opId, { ...envelope, contentCiphertext: null });
}

function restoreBody(t: Tables, op: Op): boolean {
  const stored = t.ops.get(op.opId);
  if (stored === undefined || stored.dropped === true || !isMemoryOp(stored.op) || stored.op.content !== null) return false;
  if (!isMemoryOp(op) || op.content === null) return false;
  t.ops.set(op.opId, { op: { ...stored.op, content: op.content }, contentDropped: false });
  return true;
}

/** The component of memory `id`; [] for an unknown id. */
function componentById(t: Tables, id: MemoryId): Op[] {
  return closure(t, [...(t.refs.get(id) ?? [])].flatMap((opId) => opOf(t, opId) ?? []));
}

/** A sealed op may be on a relay already, and a component op has materialized rows. */
function discardUnpushed(t: Tables, opIds: readonly OpId[]): void {
  for (const opId of opIds) {
    const stored = t.ops.get(opId);
    if (stored === undefined) continue;
    if (!isGroupOp(stored.op)) throw new Error("only group ops can be discarded");
    const state = t.sync.pushStates.get(opId) ?? "unsealed";
    if (state !== "unsealed" && state !== "sealed") throw new Error("an op that was pushed cannot be discarded");
    t.ops.delete(opId);
    t.sync.pushStates.delete(opId);
    t.sync.envelopes.delete(opId);
  }
}

/** Closure over shared opRefs (the same set as #7's componentOf), order-key ascending. */
function closure(t: Tables, seeds: readonly Op[]): Op[] {
  const seen = new Map<OpId, Op>();
  const queue: Op[] = [];
  const visit = (op: Op): void => {
    if (seen.has(op.opId) || !isComponentOp(op)) return;
    seen.set(op.opId, op);
    queue.push(op);
  };
  seeds.forEach((seed) => visit(opOf(t, seed.opId) ?? seed));
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    for (const ref of opRefs(next)) {
      for (const id of t.refs.get(ref) ?? []) {
        const op = opOf(t, id);
        if (op !== undefined) visit(op);
      }
    }
  }
  return sortByOrderKey([...seen.values()]);
}

export function createTxOps(t: Tables): StoreTx["ops"] {
  return {
    append: (op) => appendOp(t, op),
    component: (op) => closure(t, [op]),
    forComponent: (id) => componentById(t, id),
    dropBody: (opId) => dropBody(t, opId),
    restoreBody: (op) => restoreBody(t, op),
    discardUnpushed: (opIds) => discardUnpushed(t, opIds),
  };
}

function sortedOps(t: Tables): Op[] {
  return sortByOrderKey([...t.ops.values()].map((stored) => stored.op));
}

function isAfterFrontier(op: Op, frontier: Frontier): boolean {
  const seen = frontier[op.deviceId];
  return seen === undefined || op.hlc > seen;
}

function headerOf(t: Tables, opId: OpId): OpLogHeader | null {
  const stored = t.ops.get(opId);
  if (stored === undefined) return null;
  const { op } = stored;
  return {
    opId: op.opId,
    hlc: op.hlc,
    deviceId: op.deviceId,
    signerKey: op.signerKey ?? null,
    type: op.structure.type,
    refs: opRefs(op),
    contentDropped: !isGroupOp(op) && stored.contentDropped,
    bodyDropped: stored.dropped === true,
  };
}

function maxHlcPerDevice(t: Tables): Frontier {
  const max: Record<DeviceId, string> = {};
  for (const { op } of t.ops.values()) {
    const current = max[op.deviceId];
    if (current === undefined || op.hlc > current) max[op.deviceId] = op.hlc;
  }
  return max;
}

export function createOpReads(read: () => Tables): OpReads {
  return {
    since: (frontier, limit): Promise<OpPage> =>
      attempt(() => {
        requireInRange("since limit", limit, SINCE_LIMIT);
        const after = sortedOps(read()).filter((op) => isAfterFrontier(op, frontier));
        return { ops: after.slice(0, limit), more: after.length > limit };
      }),
    frontier: () => attempt(() => maxHlcPerDevice(read())),
    header: (opId) => attempt(() => headerOf(read(), opId)),
    forComponent: (id: MemoryId) => attempt(() => componentById(read(), id)),
    groupOps: () => attempt(() => sortedOps(read()).filter(isGroupOp)),
  };
}

export function createSettingsReads(read: () => Tables): SettingsReads {
  return {
    historyRetention: () =>
      attempt((): HistoryRetention | null => {
        let latest: Op | null = null;
        for (const { op } of read().ops.values()) {
          if (op.structure.type !== "group-setting/v1") continue;
          if (latest === null || compareOrderKey(op, latest) > 0) latest = op;
        }
        return latest !== null && latest.structure.type === "group-setting/v1" ? latest.structure.value : null;
      }),
  };
}
