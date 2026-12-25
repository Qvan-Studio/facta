import type { MemoryId } from "../../core/op/ids.ts";
import { compareOrderKey } from "../../core/op/order.ts";
import type { MemoryScope } from "../../core/op/types.ts";
import type { HeadFilter, MemoryReads, MemoryRecord, ScopeCount, StoreTx } from "../../core/ports/index.ts";
import type { ComponentState } from "../../core/reduce/index.ts";
import { HEADS_LIMIT, newestFirstPage, requireInRange, requirePositiveInt, rowKey } from "./cursor.ts";
import { createPruneReads } from "./prune-reads.ts";
import { createSearchReads, searchableIn } from "./search.ts";
import { attempt, dropVectors, isHeadRow, type Tables } from "./tables.ts";
import { mergeStats, NO_USAGE } from "./usage.ts";

// ---- write side: replaceComponent, applied to a private draft ----

/** componentIds of existing rows of this state's versions that belong to another component. */
function mergedComponentIds(t: Tables, state: ComponentState): Set<MemoryId> {
  const old = new Set<MemoryId>();
  for (const version of state.versions) {
    const existing = t.rows.get(version.id);
    if (existing !== undefined && existing.componentId !== state.componentId) old.add(existing.componentId);
  }
  return old;
}

function mergeUsageInto(t: Tables, componentId: MemoryId, old: ReadonlySet<MemoryId>): void {
  let merged = t.usage.get(componentId);
  for (const oldId of old) {
    const stats = t.usage.get(oldId);
    if (stats !== undefined) merged = mergeStats(merged ?? NO_USAGE, stats);
    t.usage.delete(oldId);
  }
  if (merged !== undefined) t.usage.set(componentId, merged);
}

function replaceChains(t: Tables, state: ComponentState, replacedComponents: ReadonlySet<MemoryId>): void {
  for (const [headId, row] of [...t.chains]) {
    if (replacedComponents.has(row.componentId)) t.chains.delete(headId);
  }
  for (const chain of state.chains) t.chains.set(chain.headId, { componentId: state.componentId, chain });
}

function replaceRows(t: Tables, state: ComponentState): void {
  const pinnedBy = new Map<MemoryId, boolean>();
  for (const chain of state.chains) chain.versionIds.forEach((id) => pinnedBy.set(id, chain.pinned));
  for (const version of state.versions) {
    t.rows.set(version.id, { ...version, componentId: state.componentId, pinned: pinnedBy.get(version.id) ?? false });
    // A version's content never changes, so a held vector stays valid; a dropped one is deleted.
    if (version.content === null) dropVectors(t, version.id);
  }
}

function replaceComponent(t: Tables, state: ComponentState): void {
  const old = mergedComponentIds(t, state);
  mergeUsageInto(t, state.componentId, old);
  replaceChains(t, state, new Set([state.componentId, ...old]));
  replaceRows(t, state);
}

export function createTxMemories(t: Tables): StoreTx["memories"] {
  return { replaceComponent: (state) => replaceComponent(t, state) };
}

// ---- read side ----

function matchesFilter(row: MemoryRecord, filter: HeadFilter): boolean {
  const statuses = filter.statuses ?? ["live"];
  if (!isHeadRow(row) || row.content === null || !statuses.some((s) => s === row.status)) return false;
  if (filter.scopes !== undefined && !filter.scopes.some((s) => s === row.content?.scope)) return false;
  if (filter.kinds !== undefined && !filter.kinds.some((k) => k === row.content?.kind)) return false;
  return filter.pinned === undefined || row.pinned === filter.pinned;
}

function scopeCounts(t: Tables): ScopeCount[] {
  const counts = new Map<MemoryScope, { live: number; expired: number }>();
  for (const row of t.rows.values()) {
    if (!isHeadRow(row) || row.content === null) continue;
    const entry = counts.get(row.content.scope) ?? { live: 0, expired: 0 };
    if (row.status === "live") entry.live += 1;
    else if (row.status === "expired") entry.expired += 1;
    counts.set(row.content.scope, entry);
  }
  return [...counts]
    .map(([scope, entry]) => ({ scope, ...entry }))
    .sort((a, b) => (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0));
}

function chainOf(t: Tables, id: MemoryId): MemoryRecord[] {
  const componentId = t.rows.get(id)?.componentId;
  if (componentId === undefined) return [];
  return [...t.rows.values()]
    .filter((row) => row.componentId === componentId)
    .sort((a, b) => compareOrderKey(rowKey(a), rowKey(b)));
}

/** pinned desc, useCount desc, lastActiveAt desc, order key desc; the limit applies last. */
function contextCandidates(t: Tables, scopes: readonly MemoryScope[], limit: number): MemoryRecord[] {
  requirePositiveInt("contextCandidates limit", limit);
  const usage = (row: MemoryRecord) => t.usage.get(row.componentId) ?? NO_USAGE;
  const lastActive = (row: MemoryRecord): number => usage(row).lastUsedAt ?? row.createdAt;
  return searchableIn(t, scopes)
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        usage(b).useCount - usage(a).useCount ||
        lastActive(b) - lastActive(a) ||
        compareOrderKey(rowKey(b), rowKey(a)),
    )
    .slice(0, limit);
}

function unfetchedHeads(t: Tables): MemoryId[] {
  return [...t.rows.values()]
    .filter((row) => isHeadRow(row) && row.status === "live" && row.content === null)
    .flatMap((row) => (t.ops.get(row.id)?.dropped === true ? [] : [row.id]))
    .sort();
}

export function createMemoryReads(read: () => Tables): MemoryReads {
  return {
    get: (id) => attempt(() => read().rows.get(id) ?? null),
    heads: (filter, page) =>
      attempt(() => {
        requireInRange("heads limit", page.limit, HEADS_LIMIT);
        const rows = [...read().rows.values()].filter((row) => matchesFilter(row, filter));
        return newestFirstPage(rows, page.cursor, page.limit);
      }),
    scopeCounts: () => attempt(() => scopeCounts(read())),
    chain: (id) => attempt(() => chainOf(read(), id)),
    unfetchedHeads: () => attempt(() => unfetchedHeads(read())),
    contextCandidates: (scopes, limit) => attempt(() => contextCandidates(read(), scopes, limit)),
    ...createSearchReads(read),
    ...createPruneReads(read),
  };
}
