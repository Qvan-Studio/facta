import type { MemoryId } from "../../op/ids.ts";
import type { Op } from "../../op/types.ts";
import type { DroppedLink, IgnoredOp } from "../state.ts";
import type { ForgetResult } from "./forget.ts";
import { prevOf, type CreatedVersions } from "./versions.ts";

/** Directed edges old -> new over non-forgotten versions. */
export type EdgeMap = Map<MemoryId, Set<MemoryId>>;

export interface LinkResult {
  readonly edges: EdgeMap;
  /** The Supersedes that were applied, in key order. */
  readonly applied: readonly Op[];
  readonly droppedLinks: readonly DroppedLink[];
  readonly ignored: readonly IgnoredOp[];
}

function addEdge(edges: EdgeMap, from: MemoryId, to: MemoryId): void {
  const out = edges.get(from);
  if (out === undefined) edges.set(from, new Set([to]));
  else out.add(to);
}

function hasPath(edges: EdgeMap, from: MemoryId, to: MemoryId): boolean {
  const seen = new Set<MemoryId>([from]);
  const stack = [from];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (next === to) return true;
    for (const out of edges.get(next) ?? []) {
      if (seen.has(out)) continue;
      seen.add(out);
      stack.push(out);
    }
  }
  return false;
}

/** Step 3. Revise edges first (when neither end is forgotten), then each Supersede in key
 *  order: unknown endpoint, self-link or reverse path (cycle), forgotten endpoint (dropped),
 *  repeated pair (duplicate-link), otherwise the edge old -> new. */
export function applyLinks(ops: readonly Op[], versions: CreatedVersions, forgotten: ForgetResult): LinkResult {
  const { forgottenBy } = forgotten;
  const edges: EdgeMap = new Map();
  for (const op of versions.order) {
    const prev = prevOf(op);
    if (prev !== null && !forgottenBy.has(prev) && !forgottenBy.has(op.opId)) addEdge(edges, prev, op.opId);
  }
  const applied: Op[] = [];
  const droppedLinks: DroppedLink[] = [];
  const ignored: IgnoredOp[] = [];
  const seenPairs = new Set<string>();
  for (const op of ops) {
    const s = op.structure;
    if (s.type !== "supersede/v1") continue;
    const ignore = (reason: IgnoredOp["reason"]) => ignored.push({ opId: op.opId, reason });
    const forgetOpId = forgottenBy.get(s.old) ?? forgottenBy.get(s.new);
    const pair = JSON.stringify([s.old, s.new]);
    if (!versions.byId.has(s.old) || !versions.byId.has(s.new)) ignore("unknown-target");
    else if (s.old === s.new) ignore("cycle");
    else if (forgetOpId !== undefined) droppedLinks.push({ opId: op.opId, old: s.old, new: s.new, forgetOpId });
    else if (seenPairs.has(pair)) ignore("duplicate-link");
    else if (hasPath(edges, s.new, s.old)) ignore("cycle");
    else {
      seenPairs.add(pair);
      addEdge(edges, s.old, s.new);
      applied.push(op);
    }
  }
  return { edges, applied, droppedLinks, ignored };
}
