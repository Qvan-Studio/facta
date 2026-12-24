import { compareOrderKey, sortByOrderKey } from "../../core/op/order.ts";
import type { OutboxEntry, PushState, SyncStateReads, SyncStateTxReads, SyncStateWrites } from "../../core/ports/index.ts";
import { createSnapshotReads, createSnapshotWrites } from "./snapshot.ts";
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

function readyDeletes(t: Tables): string[] {
  const onRelay = (opId: string): boolean => ["headers-pushed", "complete"].includes(stateOf(t, opId));
  return [...t.sync.relayDeletes]
    .filter(([opId, { reasonOpId, sent }]) => !sent && onRelay(opId) && stateOf(t, reasonOpId) === "complete")
    .map(([opId]) => opId);
}

function retentionReads(read: () => Tables) {
  return {
    relayDeletesReady: (limit: number, skip = 0) => attempt(() => readyDeletes(read()).slice(skip, skip + limit)),
    relayDeletesQueued: () => attempt(() => [...read().sync.relayDeletes.values()].filter((d) => !d.sent).length),
    contentGone: () =>
      attempt(() =>
        [...read().sync.contentGone.values()]
          .sort((a, b) => a.seenAt - b.seenAt || (a.opId < b.opId ? -1 : 1))
          .map((entry) => ({ ...entry })),
      ),
  };
}

function retentionWrites({ sync }: Tables) {
  return {
    queueRelayDelete: (opId: string, reasonOpId: string) => {
      if (sync.relayDeletes.get(opId)?.sent !== true) sync.relayDeletes.set(opId, { reasonOpId, sent: false });
    },
    markRelayDeleted: (opIds: readonly string[]) => {
      for (const opId of opIds) {
        const queued = sync.relayDeletes.get(opId);
        if (queued !== undefined) sync.relayDeletes.set(opId, { ...queued, sent: true });
      }
    },
    recordContentGone: (opId: string, deviceId: string, seenAt: number) => {
      if (!sync.contentGone.has(opId)) sync.contentGone.set(opId, { opId, deviceId, seenAt });
    },
    clearContentGone: (opIds: readonly string[]) => opIds.forEach((opId) => sync.contentGone.delete(opId)),
  };
}

const pendingOf = (t: Tables) =>
  structuredClone([...t.sync.pending.values()].sort((a, b) => compareOrderKey(a.header, b.header)));

export function createSyncReads(read: () => Tables): SyncStateReads {
  return {
    ...createSnapshotReads(read),
    envelope: (opId) => attempt(() => structuredClone(read().sync.envelopes.get(opId))),
    outbox: (localDeviceId, limit) => attempt(() => outboxOf(read(), localDeviceId).slice(0, limit)),
    outboxCount: (localDeviceId) => attempt(() => outboxOf(read(), localDeviceId).length),
    pullFrontier: () => attempt(() => Object.fromEntries(read().sync.frontier)),
    pending: () => attempt(() => pendingOf(read())),
    rejected: (limit) =>
      attempt(() =>
        [...read().sync.rejected.values()]
          .sort((a, b) => b.at - a.at || (a.opId < b.opId ? 1 : -1))
          .slice(0, limit),
      ),
    rejectedCount: () => attempt(() => read().sync.rejected.size),
    rejectedAmong: (opIds) => attempt(() => opIds.filter((opId) => read().sync.rejected.has(opId))),
    getValue: (key) => attempt(() => read().sync.values.get(key)),
    ...retentionReads(read),
  };
}

export function createSyncWrites(t: Tables): SyncStateWrites & SyncStateTxReads {
  const { sync } = t;
  return {
    ...createSnapshotWrites(t),
    pending: () => pendingOf(t),
    getValue: (key) => sync.values.get(key),
    saveEnvelope: (opId, envelope) => {
      // Nothing sealed may outlive the content of its op. An op that never had any is not dropped.
      const dropped = t.ops.get(opId)?.dropped === true;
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
    ...retentionWrites(t),
  };
}
