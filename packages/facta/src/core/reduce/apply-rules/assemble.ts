import type { MemoryId, OpId } from "../../op/ids.ts";
import type { ChainState, VersionState } from "../state.ts";
import type { Chains } from "./chains.ts";
import type { ForgetResult } from "./forget.ts";
import type { TargetedOps } from "./targets.ts";
import { prevOf, type CreatedVersions } from "./versions.ts";

/** Step 11. The lowest-key Trim naming each (non-forgotten) version. */
export function trimmedByVersion(targeted: TargetedOps): Map<MemoryId, OpId> {
  const trimmedBy = new Map<MemoryId, OpId>();
  for (const op of targeted.trims) {
    if (op.structure.type !== "trim/v1" || trimmedBy.has(op.structure.version)) continue;
    trimmedBy.set(op.structure.version, op.opId);
  }
  return trimmedBy;
}

/** Step 12. Forgotten -> forgotten (no head, no successor, no content); a chain head -> expired
 *  or live; every other version -> superseded. Content is null when forgotten or trimmed, else
 *  the creating op's content. Never reads content to decide anything. */
export function buildVersionStates(
  versions: CreatedVersions,
  forgotten: ForgetResult,
  chains: Chains,
  chainStates: readonly ChainState[],
  trimmedBy: ReadonlyMap<MemoryId, OpId>,
): VersionState[] {
  return versions.order.map((op): VersionState => {
    const forgottenBy = forgotten.forgottenBy.get(op.opId) ?? null;
    const chainIndex = chains.chainOf.get(op.opId);
    const chain = chainIndex === undefined ? undefined : chainStates[chainIndex];
    const trimmed = trimmedBy.get(op.opId) ?? null;
    const status =
      forgottenBy !== null ? "forgotten" : chain?.headId !== op.opId ? "superseded" : chain.expired ? "expired" : "live";
    return {
      id: op.opId,
      hlc: op.hlc,
      deviceId: op.deviceId,
      createdAt: op.structure.createdAt,
      source: op.structure.source,
      prev: prevOf(op),
      status,
      headId: forgottenBy !== null ? null : (chain?.headId ?? null),
      successorId: forgottenBy !== null ? null : (chains.successorOf.get(op.opId) ?? null),
      forkDemoted: chains.forkDemoted.has(op.opId),
      content: forgottenBy !== null || trimmed !== null ? null : op.content,
      trimmedBy: trimmed,
      forgottenBy,
    };
  });
}
