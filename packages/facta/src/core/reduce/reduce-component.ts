import { compareOrderKey } from "../op/order.ts";
import { isGroupOp, isMemoryOp, type Op } from "../op/types.ts";
import { buildVersionStates, trimmedByVersion } from "./apply-rules/assemble.ts";
import { buildChains } from "./apply-rules/chains.ts";
import { buildChainStates } from "./apply-rules/chain-state.ts";
import { applyForgets } from "./apply-rules/forget.ts";
import { applyLinks } from "./apply-rules/links.ts";
import { classifyTargeted } from "./apply-rules/targets.ts";
import { createVersions } from "./apply-rules/versions.ts";
import type { ComponentState, IgnoredOp } from "./state.ts";

/** The input is not a valid component op list (unsorted, duplicate opId, group op, no memory op).
 *  Semantically odd but well-formed ops never throw; they land in `ignored` or `droppedLinks`. */
export class ReduceInputError extends Error {
  override readonly name = "ReduceInputError";
}

function checkInput(ops: readonly Op[]): void {
  const opIds = new Set<string>();
  ops.forEach((op, i) => {
    if (isGroupOp(op)) throw new ReduceInputError(`group op ${op.opId} belongs to no component`);
    if (opIds.has(op.opId)) throw new ReduceInputError(`duplicate opId ${op.opId}`);
    opIds.add(op.opId);
    const before = ops[i - 1];
    if (before !== undefined && compareOrderKey(before, op) >= 0) {
      throw new ReduceInputError(`ops are not strictly ascending by order key at ${op.opId}`);
    }
  });
  if (!ops.some(isMemoryOp)) throw new ReduceInputError("a component needs at least one Remember or Revise");
}

/** The state of one component: a pure function of its op set. `ops` must be sorted by order key. */
export function reduceComponent(ops: readonly Op[]): ComponentState {
  checkInput(ops);
  const versions = createVersions(ops);
  const forgotten = applyForgets(ops, versions);
  const links = applyLinks(ops, versions, forgotten);
  const live = versions.order.map((op) => op.opId).filter((id) => !forgotten.forgottenBy.has(id));
  const chains = buildChains(live, links.edges, versions);
  const targeted = classifyTargeted(ops, versions, forgotten);
  const chainStates = buildChainStates(versions, chains, targeted, links);
  const versionStates = buildVersionStates(versions, forgotten, chains, chainStates, trimmedByVersion(targeted));

  const ignoredById = new Map<string, IgnoredOp>();
  for (const entry of [...versions.ignored, ...forgotten.ignored, ...links.ignored, ...targeted.ignored]) {
    ignoredById.set(entry.opId, entry);
  }
  return {
    componentId: versions.order[0]?.opId ?? ops.find(isMemoryOp)!.opId,
    versions: versionStates,
    chains: chainStates,
    droppedLinks: links.droppedLinks,
    forgottenConcurrent: forgotten.concurrent,
    ignored: ops.flatMap((op) => ignoredById.get(op.opId) ?? []),
    contentToDrop: versionStates.filter((v) => v.forgottenBy !== null || v.trimmedBy !== null).map((v) => v.id),
    opIds: ops.map((op) => op.opId),
  };
}
