import { compareOrderKey, sortByOrderKey } from "../../core/op/order.ts";
import type { OutboxEntry, PushState, SyncStateReads, SyncStateWrites } from "../../core/ports/index.ts";
import { attempt, type Tables } from "./tables.ts";

/* The sync sub-port over `Tables`. Everything is cloned on the way in and out, bytes included. */

const stateOf = (t: Tables, opId: string): PushState => t.sync.pushStates.get(opId) ?? "unsealed";

function outboxOf(t: Tables, localDeviceId: string): OutboxEntry[] {
  const mine = [...t.ops.values()]
    .map((stored) => stored.op)
    .filter((op) => op.deviceId === localDeviceId && !["complete", "conflict"].includes(stateOf(t, op.opId)));
  return sortByOrderKey(mine).map((op) => ({
    opId: op.opId,
    op,
    state: stateOf(t, op.opId),
    envelope: structuredClone(t.sync.envelopes.get(op.opId) ?? null),
  }));
}

export function createSyncReads(read: () => Tables): SyncStateReads {
  return {
    envelope: (opId) => attempt(() => structuredClone(read().sync.envelopes.get(opId))),
    outbox: (localDeviceId, limit) => attempt(() => outboxOf(read(), localDeviceId).slice(0, limit)),
    outboxCount: (localDeviceId) => attempt(() => outboxOf(read(), localDeviceId).length),
    pullFrontier: () => attempt(() => Object.fromEntries(read().sync.frontier)),
    pending: () =>
      attempt(() => structuredClone([...read().sync.pending.values()].sort((a, b) => compareOrderKey(a.header, b.header)))),
    rejected: (limit) =>
      attempt(() =>
        [...read().sync.rejected.values()]
          .sort((a, b) => b.at - a.at || (a.opId < b.opId ? 1 : -1))
          .slice(0, limit),
      ),
    rejectedCount: () => attempt(() => read().sync.rejected.size),
    getValue: (key) => attempt(() => read().sync.values.get(key)),
  };
}

export function createSyncWrites(t: Tables): SyncStateWrites {
  const { sync } = t;
  return {
    saveEnvelope: (opId, envelope) => {
      // An op whose content was dropped gets none back: a push may seal what it read before.
      const dropped = t.ops.get(opId)?.contentDropped === true;
      sync.envelopes.set(opId, structuredClone(dropped ? { ...envelope, contentCiphertext: null } : envelope));
    },
    setPushState: (opIds, state) => opIds.forEach((opId) => sync.pushStates.set(opId, state)),
    dropContentCiphertext: (opId) => {
      const envelope = sync.envelopes.get(opId);
      if (envelope !== undefined) sync.envelopes.set(opId, { ...envelope, contentCiphertext: null });
    },
    setPullFrontier: (frontier) => {
      sync.frontier.clear();
      for (const [deviceId, hlc] of Object.entries(frontier)) sync.frontier.set(deviceId, hlc);
    },
    putPending: (entry) => void sync.pending.set(entry.opId, structuredClone(entry)),
    removePending: (opId) => void sync.pending.delete(opId),
    recordRejected: (entry) => {
      if (!sync.rejected.has(entry.opId)) sync.rejected.set(entry.opId, { ...entry });
    },
    setValue: (key, value) => void sync.values.set(key, value),
  };
}
