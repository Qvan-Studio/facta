import type { MemoryId, OpId } from "../../op/ids.ts";
import type { Op } from "../../op/types.ts";
import type { ForgottenConcurrent, IgnoredOp } from "../state.ts";
import { prevOf, type CreatedVersions } from "./versions.ts";

export interface ForgetResult {
  /** The forgotten set F, each version mapped to the lowest-key Forget that reaches it. */
  readonly forgottenBy: ReadonlyMap<MemoryId, OpId>;
  readonly concurrent: readonly ForgottenConcurrent[];
  readonly ignored: readonly IgnoredOp[];
}

function reviseChildren(versions: CreatedVersions): Map<MemoryId, MemoryId[]> {
  const children = new Map<MemoryId, MemoryId[]>();
  for (const op of versions.order) {
    const prev = prevOf(op);
    if (prev === null) continue;
    const list = children.get(prev);
    if (list === undefined) children.set(prev, [op.opId]);
    else list.push(op.opId);
  }
  return children;
}

function descendantClosure(seeds: Iterable<MemoryId>, children: ReadonlyMap<MemoryId, readonly MemoryId[]>): Set<MemoryId> {
  const reached = new Set<MemoryId>(seeds);
  const queue = [...reached];
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    for (const child of children.get(next) ?? []) {
      if (reached.has(child)) continue;
      reached.add(child);
      queue.push(child);
    }
  }
  return reached;
}

/** Step 2. Seeds = {target} + versions (restricted to created versions), closed under "is a
 *  Revise whose prev is in the set". Supersede links are not followed: that keeps a joined
 *  memory the author had not seen. F is a union, so the order of Forgets cannot change it; they
 *  are processed in key order so forgottenBy is the lowest-key Forget reaching a version. */
export function applyForgets(ops: readonly Op[], versions: CreatedVersions): ForgetResult {
  const children = reviseChildren(versions);
  const forgottenBy = new Map<MemoryId, OpId>();
  const concurrent: ForgottenConcurrent[] = [];
  const ignored: IgnoredOp[] = [];
  for (const op of ops) {
    const s = op.structure;
    if (s.type !== "forget/v1") continue;
    if (!versions.byId.has(s.target)) {
      ignored.push({ opId: op.opId, reason: "unknown-target" });
      continue;
    }
    const seeds = new Set([s.target, ...s.versions].filter((id) => versions.byId.has(id)));
    const reached = [...descendantClosure(seeds, children)].sort((a, b) => versions.rank.get(a)! - versions.rank.get(b)!);
    for (const id of reached) {
      if (forgottenBy.has(id)) continue;
      forgottenBy.set(id, op.opId);
      if (!seeds.has(id)) concurrent.push({ forgetOpId: op.opId, versionId: id });
    }
  }
  return { forgottenBy, concurrent, ignored };
}
