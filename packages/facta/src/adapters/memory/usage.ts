import type { MemoryId } from "../../core/op/ids.ts";
import type { EmbedJob, UsageStats, UsageStore, VectorStore } from "../../core/ports/index.ts";
import { requirePositiveInt } from "./cursor.ts";
import { attempt, isSearchable, vectorKey, type Tables } from "./tables.ts";
import { sortByOrderKey } from "../../core/op/order.ts";

export const NO_USAGE: UsageStats = { useCount: 0, lastUsedAt: null, lastSurfacedAt: null, lastSurfacedTouchAt: null };

function maxOf(a: number | null, b: number | null): number | null {
  return a === null ? b : b === null ? a : Math.max(a, b);
}

/** Sum of counts, max of each timestamp: how two components' usage combine on a merge. */
export function mergeStats(a: UsageStats, b: UsageStats): UsageStats {
  return {
    useCount: a.useCount + b.useCount,
    lastUsedAt: maxOf(a.lastUsedAt, b.lastUsedAt),
    lastSurfacedAt: maxOf(a.lastSurfacedAt, b.lastSurfacedAt),
    lastSurfacedTouchAt: maxOf(a.lastSurfacedTouchAt, b.lastSurfacedTouchAt),
  };
}

/** Distinct usage keys (componentIds) of the known ids; unknown ids are dropped. */
function componentIdsOf(t: Tables, ids: readonly MemoryId[]): MemoryId[] {
  const keys = new Set<MemoryId>();
  for (const id of ids) {
    const row = t.rows.get(id);
    if (row !== undefined) keys.add(row.componentId);
  }
  return [...keys];
}

export type Mutate = (apply: (draft: Tables) => void) => void;

function update(mutate: Mutate, ids: readonly MemoryId[], change: (stats: UsageStats) => UsageStats): Promise<void> {
  return attempt(() =>
    mutate((draft) => {
      for (const key of componentIdsOf(draft, ids)) draft.usage.set(key, change(draft.usage.get(key) ?? NO_USAGE));
    }),
  );
}

export function createUsageStore(read: () => Tables, mutate: Mutate): UsageStore {
  return {
    markSurfaced: (ids, at) =>
      update(mutate, ids, (s) => ({ ...s, lastSurfacedAt: maxOf(s.lastSurfacedAt, at) })),
    markSurfacedTouch: (ids, at) =>
      update(mutate, ids, (s) => ({ ...s, lastSurfacedTouchAt: maxOf(s.lastSurfacedTouchAt, at) })),
    recordUsage: (ids, at) =>
      update(mutate, ids, (s) => ({ ...s, useCount: s.useCount + 1, lastUsedAt: maxOf(s.lastUsedAt, at) })),
    usage: (ids) =>
      attempt(() => {
        const t = read();
        const result = new Map<MemoryId, UsageStats>();
        for (const id of ids) {
          const row = t.rows.get(id);
          if (row !== undefined) result.set(id, t.usage.get(row.componentId) ?? NO_USAGE);
        }
        return result;
      }),
  };
}

function pendingRows(t: Tables, fingerprint: string): EmbedJob[] {
  const rows = [...t.rows.values()].filter(
    (row) => isSearchable(row) && !t.vectors.has(vectorKey(fingerprint, row.id)),
  );
  return sortByOrderKey(rows.map((row) => ({ hlc: row.hlc, deviceId: row.deviceId, opId: row.id, row }))).flatMap(
    ({ row }) => (row.content === null ? [] : [{ id: row.id, text: row.content.text }]),
  );
}

export function createVectorStore(read: () => Tables, mutate: Mutate): VectorStore {
  return {
    pending: (fingerprint, limit) =>
      attempt(() => {
        requirePositiveInt("pending limit", limit);
        return pendingRows(read(), fingerprint).slice(0, limit);
      }),
    set: (versionId, fingerprint, vector) =>
      attempt(() => {
        const row = read().rows.get(versionId);
        if (row === undefined || !isSearchable(row)) return "skipped" as const;
        const stored = { fingerprint, vector: Float32Array.from(vector) };
        mutate((draft) => draft.vectors.set(vectorKey(fingerprint, versionId), stored));
        return "stored" as const;
      }),
    backlog: (fingerprint) => attempt(() => pendingRows(read(), fingerprint).length),
  };
}
