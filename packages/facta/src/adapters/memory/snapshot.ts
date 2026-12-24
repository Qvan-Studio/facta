import { compareOrderKey, sortByOrderKey } from "../../core/op/order.ts";
import type { SnapshotStateReads, SnapshotStateWrites } from "../../core/ports/index.ts";
import { attempt, type Tables } from "./tables.ts";

/* The snapshot and resync part of the sync sub-port over `Tables`. */

const TRUST = new Set(["device-add/v1", "device-remove/v1", "key-epoch/v1", "recovery-rotate/v1"]);

function applied(t: Tables) {
  const ops = [...t.ops.values()].map((stored) => stored.op);
  return sortByOrderKey(ops.filter((op) => t.sync.pushStates.get(op.opId) === "complete")).flatMap((op) => {
    const envelope = t.sync.envelopes.get(op.opId);
    return envelope === undefined ? [] : [{ op, envelope: { ...envelope, contentCiphertext: null } }];
  });
}

const newestFirst = (t: Tables) =>
  [...t.sync.ignored.values()].sort((a, b) => b.recordedAt - a.recordedAt || (a.opId < b.opId ? 1 : -1));

export function createSnapshotReads(read: () => Tables): SnapshotStateReads {
  return {
    snapshotEnvelopes: (after, limit) =>
      attempt(() => {
        const rest = applied(read()).filter((e) => after === null || compareOrderKey(e.op, after) > 0);
        return structuredClone(rest.slice(0, limit));
      }),
    snapshotStats: () =>
      attempt(() => {
        const ops = sortByOrderKey([...read().ops.values()].map((stored) => stored.op));
        return { count: applied(read()).length, firstHlc: ops[0]?.hlc ?? null };
      }),
    hasForeignOps: (localDeviceId) =>
      attempt(() =>
        [...read().ops.values()].some(({ op }) => op.deviceId !== localDeviceId && !TRUST.has(op.structure.type)),
      ),
    ignoredAfterResync: (limit) => attempt(() => structuredClone(newestFirst(read()).slice(0, limit))),
    ignoredAfterResyncCount: () => attempt(() => read().sync.ignored.size),
  };
}

export function createSnapshotWrites(t: Tables): SnapshotStateWrites {
  return {
    recordIgnoredAfterResync: (entry) => {
      if (!t.sync.ignored.has(entry.opId)) t.sync.ignored.set(entry.opId, { ...entry });
    },
  };
}
