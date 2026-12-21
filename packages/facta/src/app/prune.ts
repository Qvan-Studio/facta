import type { MemoryId } from "../core/op/ids.ts";
import type { ExpireStructure, TrimStructure } from "../core/op/types.ts";
import { expireCutoffMs, isKeeper, isTrimEligible } from "../core/keeper.ts";
import { buildOp } from "./build-op.ts";
import { commitOps } from "./commit.ts";
import type { AppDeps, CallContext } from "./deps.ts";
import { PRUNE_MAX_OPS_PER_RUN, PRUNE_PAGE } from "./limits.ts";
import { parseCall } from "./validate.ts";

export interface PruneResult {
  readonly expired: readonly MemoryId[];
  readonly trimmed: readonly MemoryId[];
  /** True when the run stopped at the op cap with more work found; run it again. */
  readonly more: boolean;
}

/** Internal knobs. Not part of the `MemoryService` facade or any input schema; tests lower the cap. */
export interface PruneOptions {
  readonly maxOps?: number; // default PRUNE_MAX_OPS_PER_RUN
}

/** What one run has done so far. The only mutable state in this file; it never leaves `prune`. */
interface Run {
  readonly now: number;
  readonly maxOps: number;
  readonly expired: MemoryId[];
  readonly trimmed: MemoryId[];
  more: boolean;
}

/** True when the cap is reached, which also marks the run as having more work (it was just found). */
function capReached(run: Run): boolean {
  if (run.expired.length + run.trimmed.length < run.maxOps) return false;
  run.more = true;
  return true;
}

/**
 * Expire: every live chain that fails the keeper rule gets `Expire{chain: head, cutoff}`.
 * The cutoff is the start of the keeper window (`now - 180 days`), not `now`: a Touch made
 * inside the window on a device that was offline when this device pruned must revive the chain
 * on merge (docs/design.md, "Prune"). Only `manual` chains are keepers by source; `agent` and
 * `extracted` memories are kept by use (a `used` Touch), recent creation or recent surfacing.
 * Prune never emits `Forget`. One transaction per op; a failure stops the run and is thrown.
 */
async function expirePhase(deps: AppDeps, run: Run): Promise<void> {
  const cutoff = expireCutoffMs(run.now);
  let cursor: string | null = null;
  do {
    const page = await deps.store.memories.pruneCandidates({ cursor, limit: PRUNE_PAGE });
    for (const candidate of page.items) {
      if (candidate.expired || isKeeper(candidate.keeper, run.now)) continue;
      if (capReached(run)) return;
      const structure: ExpireStructure = { type: "expire/v1", chain: candidate.chainId, cutoff };
      await commitOps(deps.store, [buildOp(deps, structure, null)]);
      run.expired.push(candidate.chainId);
    }
    cursor = page.cursor;
  } while (cursor !== null);
}

/**
 * Trim: old non-head versions, only while the group's history setting is `trim`. With no
 * `GroupSetting{history}` the default is `keep`: trimming is opt-in because history is the
 * product. A demoted fork successor is never trimmed (`isTrimEligible` checks `forkDemoted`);
 * releasing it after the user has seen it in `facta status` comes with #34. The Trim drops the
 * version's content inside `applyOpsInTx`.
 */
async function trimPhase(deps: AppDeps, run: Run): Promise<void> {
  const history = (await deps.store.settings.historyRetention()) ?? "keep";
  if (history !== "trim") return;
  let cursor: string | null = null;
  do {
    const page = await deps.store.memories.trimCandidates({ cursor, limit: PRUNE_PAGE });
    for (const candidate of page.items) {
      if (!isTrimEligible(candidate, run.now, history)) continue;
      if (capReached(run)) return;
      const structure: TrimStructure = { type: "trim/v1", version: candidate.versionId };
      await commitOps(deps.store, [buildOp(deps, structure, null)]);
      run.trimmed.push(candidate.versionId);
    }
    cursor = page.cursor;
  } while (cursor !== null);
}

/**
 * Keeper rule -> Expire, then Trim, stopping at the op cap. The daemon schedules it (#34); this
 * is only the service. Each op is its own transaction because each touches one component.
 */
export async function prune(deps: AppDeps, ctx: CallContext, options: PruneOptions = {}): Promise<PruneResult> {
  parseCall(ctx);
  const run: Run = {
    now: deps.clock.wallMs(),
    maxOps: options.maxOps ?? PRUNE_MAX_OPS_PER_RUN,
    expired: [],
    trimmed: [],
    more: false,
  };
  await expirePhase(deps, run);
  if (!run.more) await trimPhase(deps, run);
  return { expired: run.expired, trimmed: run.trimmed, more: run.more };
}
