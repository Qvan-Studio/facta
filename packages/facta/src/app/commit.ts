import type { Op } from "../core/op/types.ts";
import type { Store } from "../core/ports/index.ts";
import { applyOpsInTx, type ApplyResult } from "./apply-ops.ts";
import { ConflictError } from "./errors.ts";

/**
 * The one way a service writes: `store.transact(tx => applyOpsInTx(tx, ops))`. `check` runs
 * inside the transaction, so it must be synchronous; throwing from it rolls everything back.
 */
export function commitOps(
  store: Store,
  ops: readonly Op[],
  check?: (result: ApplyResult) => void,
): Promise<ApplyResult> {
  return store.transact((tx) => {
    const result = applyOpsInTx(tx, ops);
    check?.(result);
    return result;
  });
}

/** True when the version `id` ended up live in one of the re-reduced components. */
export function isLiveIn(result: ApplyResult, id: string): boolean {
  return result.states.some((state) => state.versions.some((v) => v.id === id && v.status === "live"));
}

/** `check` for a Revise: the reducer ignores a Revise whose prev was forgotten meanwhile. */
export function requireLive(id: string): (result: ApplyResult) => void {
  return (result) => {
    if (!isLiveIn(result, id)) throw new ConflictError();
  };
}

/** Runs the whole use case; on ConflictError runs it once more and lets a second one escape. */
export async function retryOnConflict<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    if (!(error instanceof ConflictError)) throw error;
    return attempt();
  }
}
