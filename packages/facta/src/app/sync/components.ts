import type { MemoryId, OpId } from "../../core/op/ids.ts";
import type { Frontier, Op } from "../../core/op/types.ts";
import type { Store } from "../../core/ports/index.ts";
import { partitionComponents } from "../../core/reduce/component.ts";
import { reduceComponent } from "../../core/reduce/reduce-component.ts";
import { advanceFrontier } from "../../core/sync/frontier.ts";

/*
 * Forks and versions a Forget removed unseen. The Store materializes neither, so they are reduced
 * again from the op log, for the components that can have them.
 */

const PAGE = 1000;

export interface ForkFact {
  readonly componentId: MemoryId;
  readonly winnerId: MemoryId;
  readonly demotedId: MemoryId;
}

export interface DroppedFact {
  readonly versionId: MemoryId;
  readonly forgetOpId: OpId;
  /** The Forget op: who forgot, and when. */
  readonly forget: Op;
}

async function allOps(store: Store): Promise<Op[]> {
  const ops: Op[] = [];
  let seen: Frontier = {};
  for (;;) {
    const page = await store.ops.since(seen, PAGE);
    ops.push(...page.ops);
    if (!page.more) return ops;
    seen = advanceFrontier(seen, page.ops);
  }
}

/** A fork needs two successors and a dropped version a Forget: the rest is not reduced. */
function canHaveFacts(ops: readonly Op[]): boolean {
  let successors = 0;
  for (const { structure } of ops) {
    if (structure.type === "forget/v1") return true;
    if (structure.type === "revise/v1" || structure.type === "supersede/v1") successors += 1;
  }
  return successors > 1;
}

export async function componentFacts(store: Store): Promise<{ forks: ForkFact[]; dropped: DroppedFact[] }> {
  const forks: ForkFact[] = [];
  const dropped: DroppedFact[] = [];
  for (const ops of partitionComponents(await allOps(store))) {
    if (!canHaveFacts(ops) || !ops.some((op) => op.structure.type === "remember/v1" || op.structure.type === "revise/v1")) continue;
    const state = reduceComponent(ops);
    for (const chain of state.chains) {
      forks.push(...chain.forks.map(({ winnerId, demotedId }) => ({ componentId: state.componentId, winnerId, demotedId })));
    }
    for (const { versionId, forgetOpId } of state.forgottenConcurrent) {
      const forget = ops.find((op) => op.opId === forgetOpId);
      if (forget !== undefined) dropped.push({ versionId, forgetOpId, forget });
    }
  }
  return { forks, dropped };
}
