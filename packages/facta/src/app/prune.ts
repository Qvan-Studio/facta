import type { MemoryId } from "../core/op/ids.ts";
import type { ExpireStructure, Op, TrimStructure } from "../core/op/types.ts";
import type { StoreTx } from "../core/ports/index.ts";
import { expireCutoffMs, isKeeper, isTrimEligible } from "../core/keeper.ts";
import { buildOp } from "./build-op.ts";
import { applyOpsInTx } from "./apply-ops.ts";
import type { AppDeps, CallContext, LogGate } from "./deps.ts";
import { PRUNE_MAX_OPS_PER_RUN, PRUNE_PAGE } from "./limits.ts";
import { readSeenForks } from "./seen-forks.ts";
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
  readonly open: LogGate;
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

/** Writes one op of the run, asking `open` in the same transaction. False: nothing was written. */
function commitWhile(deps: AppDeps, open: LogGate, op: Op): Promise<boolean> {
  return deps.store.transact((tx) => {
    if (!open(tx)) return false;
    applyOpsInTx(tx, [op]);
    return true;
  });
}

/** A held op that is unread, or is a group setting, may be the `keep` that replaced `trim`. */
function settingMayBeHeld(tx: StoreTx): boolean {
  return tx.sync.pending().some(({ op }) => op === null || op.structure.type === "group-setting/v1");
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
      if (!(await commitWhile(deps, run.open, buildOp(deps, structure, null)))) return;
      run.expired.push(candidate.chainId);
    }
    cursor = page.cursor;
  } while (cursor !== null);
}

/**
 * Trim: old non-head versions, only while the group's history setting is `trim`. With no
 * `GroupSetting{history}` the default is `keep`: trimming is opt-in because history is the
 * product. A demoted fork successor is trimmed only once this device has shown it to the user in
 * `facta status`. The Trim drops the version's content inside `applyOpsInTx`.
 */
async function trimPhase(deps: AppDeps, run: Run): Promise<void> {
  const history = (await deps.store.settings.historyRetention()) ?? "keep";
  if (history !== "trim") return;
  const seenForks = await readSeenForks(deps.store);
  // A Trim is final, so it is written only while the setting it rests on cannot have changed.
  const open: LogGate = (tx) => run.open(tx) && !settingMayBeHeld(tx);
  let cursor: string | null = null;
  do {
    const page = await deps.store.memories.trimCandidates({ cursor, limit: PRUNE_PAGE });
    for (const candidate of page.items) {
      const unseenFork = candidate.forkDemoted && !seenForks.has(candidate.versionId);
      if (!isTrimEligible({ ...candidate, forkDemoted: unseenFork }, run.now, history)) continue;
      if (capReached(run)) return;
      const structure: TrimStructure = { type: "trim/v1", version: candidate.versionId };
      if (!(await commitWhile(deps, open, buildOp(deps, structure, null)))) return;
      run.trimmed.push(candidate.versionId);
    }
    cursor = page.cursor;
  } while (cursor !== null);
}

/**
 * Keeper rule -> Expire, then Trim, stopping at the op cap. The daemon schedules it
 * (daemon/prune-schedule.ts); this is only the service. Each op is its own transaction because each
 * touches one component, and each asks the log gate, however the run was started.
 */
export async function prune(deps: AppDeps, ctx: CallContext, options: PruneOptions = {}): Promise<PruneResult> {
  parseCall(ctx);
  const run: Run = {
    now: deps.clock.wallMs(),
    open: (await deps.logGate?.()) ?? (() => true),
    maxOps: options.maxOps ?? PRUNE_MAX_OPS_PER_RUN,
    expired: [],
    trimmed: [],
    more: false,
  };
  await expirePhase(deps, run);
  if (!run.more) await trimPhase(deps, run);
  return { expired: run.expired, trimmed: run.trimmed, more: run.more };
}
