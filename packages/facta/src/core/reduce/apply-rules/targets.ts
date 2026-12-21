import type { MemoryId } from "../../op/ids.ts";
import type { Op } from "../../op/types.ts";
import type { IgnoredOp } from "../state.ts";
import type { ForgetResult } from "./forget.ts";
import type { CreatedVersions } from "./versions.ts";

/** Pin, Touch, Expire and Trim ops that name a live (created, non-forgotten) version. */
export interface TargetedOps {
  readonly pins: readonly Op[];
  readonly touches: readonly Op[];
  readonly expires: readonly Op[];
  readonly trims: readonly Op[];
  readonly ignored: readonly IgnoredOp[];
}

function targetOf(op: Op): MemoryId | null {
  const s = op.structure;
  switch (s.type) {
    case "pin/v1":
    case "touch/v1":
    case "expire/v1":
      return s.chain;
    case "trim/v1":
      return s.version;
    default:
      return null;
  }
}

/** Step 7 (classification half): an op naming a forgotten version is ignored as
 *  target-forgotten; one naming an id that is not a created version, as unknown-target. */
export function classifyTargeted(ops: readonly Op[], versions: CreatedVersions, forgotten: ForgetResult): TargetedOps {
  const buckets: Record<string, Op[]> = { "pin/v1": [], "touch/v1": [], "expire/v1": [], "trim/v1": [] };
  const ignored: IgnoredOp[] = [];
  for (const op of ops) {
    const target = targetOf(op);
    if (target === null) continue;
    if (!versions.byId.has(target)) ignored.push({ opId: op.opId, reason: "unknown-target" });
    else if (forgotten.forgottenBy.has(target)) ignored.push({ opId: op.opId, reason: "target-forgotten" });
    else buckets[op.structure.type]!.push(op);
  }
  return {
    pins: buckets["pin/v1"]!,
    touches: buckets["touch/v1"]!,
    expires: buckets["expire/v1"]!,
    trims: buckets["trim/v1"]!,
    ignored,
  };
}
