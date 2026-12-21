import type { MemoryId } from "../core/op/ids.ts";
import type { TouchKind } from "../core/op/types.ts";
import { needsSurfacedTouch } from "../core/keeper.ts";
import { buildOp } from "./build-op.ts";
import { commitOps } from "./commit.ts";
import type { AppDeps } from "./deps.ts";
import type { AppWarning } from "./errors.ts";

/*
 * Touch ops are the synced "still in use" signal; usage counters are device-local and never
 * drive a delete (docs/design.md, "Prune"). A read must not fail because a Touch could not be
 * written (a failed commit, or a blocked clock), so every failure here becomes a warning.
 * Touch ops carry no content; a Touch names any chain member, and callers pass the head id.
 */

const NOT_RECORDED: readonly AppWarning[] = ["touch_not_recorded"];

/** One Touch per id in one transaction. Nothing awaits inside `transact`; empty `ids` opens none. */
async function emitTouches(deps: AppDeps, ids: readonly MemoryId[], kind: TouchKind): Promise<readonly AppWarning[]> {
  if (ids.length === 0) return [];
  try {
    const ops = ids.map((chain) => buildOp(deps, { type: "touch/v1", chain, kind }, null));
    await commitOps(deps.store, ops);
    return [];
  } catch {
    return NOT_RECORDED;
  }
}

/** One Touch{kind:'used'} per id, all in one commitOps. */
export function emitUsedTouches(deps: AppDeps, ids: readonly MemoryId[]): Promise<readonly AppWarning[]> {
  return emitTouches(deps, ids, "used");
}

/**
 * One Touch{kind:'surfaced'} per id in one commitOps, and only after it committed
 * `usage.markSurfacedTouch(ids, now)`, so a failed commit is retried on the next display.
 */
export async function emitSurfacedTouches(
  deps: AppDeps,
  ids: readonly MemoryId[],
  now: number,
): Promise<readonly AppWarning[]> {
  const warnings = await emitTouches(deps, ids, "surfaced");
  if (warnings.length > 0 || ids.length === 0) return warnings;
  try {
    await deps.store.usage.markSurfacedTouch(ids, now);
    return [];
  } catch {
    return ["usage_not_recorded"];
  }
}

/** Ids whose chain has no surfaced Touch from this device in the last 30 days, or null when usage cannot be read. */
async function idsDueForTouch(deps: AppDeps, ids: readonly MemoryId[], now: number): Promise<readonly MemoryId[] | null> {
  try {
    const usage = await deps.store.usage.usage(ids);
    // The interval counts from lastSurfacedTouchAt, not lastSurfacedAt: markSurfaced runs on
    // every display, so lastSurfacedAt is always recent.
    return ids.filter((id) => needsSurfacedTouch(usage.get(id)?.lastSurfacedTouchAt ?? null, now));
  } catch {
    return null;
  }
}

/**
 * The whole surfacing step `context` uses, and #23's per-prompt route: Touch the chains that are
 * due (at most one per chain per device per 30 days), then record the display. Touches commit
 * before usage is written. Surfacing never changes recency: this never calls `recordUsage`.
 */
export async function surfaceMemories(
  deps: AppDeps,
  ids: readonly MemoryId[],
  now: number,
): Promise<readonly AppWarning[]> {
  if (ids.length === 0) return [];
  const warnings = new Set<AppWarning>();
  const due = await idsDueForTouch(deps, ids, now);
  if (due === null) warnings.add("usage_not_recorded");
  else for (const warning of await emitSurfacedTouches(deps, due, now)) warnings.add(warning);
  try {
    await deps.store.usage.markSurfaced(ids, now);
  } catch {
    warnings.add("usage_not_recorded");
  }
  return [...warnings];
}
