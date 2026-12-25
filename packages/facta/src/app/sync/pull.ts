import { decodeHlc, isAheadOfLocal } from "../../core/hlc.ts";
import type { Frontier } from "../../core/op/types.ts";
import { absorbKeyEpochs } from "../key-epochs.ts";
import { advanceFrontier } from "../../core/sync/frontier.ts";
import { rekeyIfNeeded } from "../rekey.ts";
import { CAUGHT_UP_AT, CAUGHT_UP_GROUP } from "../retention.ts";
import type { Run } from "./classify.ts";
import { commitOutcomes } from "./commit.ts";
import { openPage } from "./page.ts";
import { release } from "./release.ts";
import { createAdmission, signerOf } from "./trust.ts";
import type { Outcome, PreviewEntry, PullSummary, SyncDeps } from "./types.ts";
import type { Taken } from "./verify-header.ts";

/* Everything after the persisted frontier: verify, open, hold or apply, page by page. */

const PAGE_LIMIT = 1000;
const EXCERPT_UNITS = 80;

const NOTHING: PullSummary = { applied: 0, held: 0, rejected: 0, released: 0 };

/**
 * An unverified header counts only up to the drift cap: a forged one far ahead would otherwise
 * move the frontier past every real header of that device. A device-add under another device's id
 * is allowed from any signer, so only the author's own key or the recovery key is believed past it.
 */
function counted(deps: SyncDeps, run: Run, outcome: Outcome): boolean {
  const signer = signerOf(outcome.header);
  const authored = signer === outcome.header.deviceId || signer === run.admission.recoveryKey;
  const verified =
    outcome.kind === "apply" ||
    ((outcome.kind === "skip" || outcome.kind === "reject") && outcome.verified) ||
    (outcome.kind === "hold" && outcome.reason.kind !== "unknown-signer");
  if (verified && authored) return true;
  try {
    return !isAheadOfLocal(decodeHlc(outcome.header.hlc), deps.clock.wallMs());
  } catch {
    return false; // not even an hlc
  }
}

function preview(outcome: Outcome): PreviewEntry[] {
  if ((outcome.kind !== "apply" && outcome.kind !== "hold") || outcome.op === null) return [];
  const { deviceId, hlc, structure, content } = outcome.op;
  const excerpt = content?.text.slice(0, EXCERPT_UNITS) ?? null;
  return [{ deviceId, opType: structure.type, scope: content?.scope ?? null, excerpt, hlc }];
}

function tally(summary: PullSummary, outcomes: readonly Outcome[]): PullSummary {
  const count = (kind: Outcome["kind"]): number => outcomes.filter((o) => o.kind === kind).length;
  return {
    ...summary,
    applied: summary.applied + count("apply"),
    held: summary.held + count("hold"),
    rejected: summary.rejected + count("reject"),
  };
}

const moved = (from: Frontier, to: Frontier): boolean => Object.keys(to).some((id) => from[id] !== to[id]);

/** `complete`: the relay said there was no page after the last one read. */
async function pullPages(deps: SyncDeps, run: Run, dryRun: boolean): Promise<{ summary: PullSummary; complete: boolean }> {
  let summary = NOTHING;
  const previews: PreviewEntry[] = [];
  const seen = new Map<string, Taken>();
  let since = await deps.store.sync.pullFrontier();
  let complete = false;
  for (;;) {
    const page = await deps.transport.pullHeaders(since, PAGE_LIMIT);
    const pending = new Map((await deps.store.sync.pending()).map((entry) => [entry.opId, entry]));
    const { outcomes, error } = await openPage(deps, { run, pending, seen }, page.headers);
    const headers = outcomes.filter((o) => counted(deps, run, o)).map((o) => o.header);
    const frontier = advanceFrontier(since, headers);
    if (!dryRun) {
      await commitOutcomes(deps, { outcomes, previous: pending, frontier });
      await absorbKeyEpochs(deps);
    }
    if (error !== undefined) throw error;
    summary = tally(summary, outcomes);
    if (dryRun) previews.push(...outcomes.flatMap(preview));
    // A relay that repeats itself would otherwise keep us here.
    complete = !page.more;
    if (complete || !moved(since, frontier)) break;
    since = frontier;
  }
  return { summary: dryRun ? { ...summary, preview: previews } : summary, complete };
}

/** This pull reached the last page: prune may delete again, for the next 24 hours. */
async function recordCaughtUp(deps: SyncDeps): Promise<void> {
  const group = deps.currentSyncGroupId();
  const at = String(deps.clock.wallMs());
  await deps.store.transact((tx) => {
    tx.sync.setValue(CAUGHT_UP_GROUP, group);
    tx.sync.setValue(CAUGHT_UP_AT, at);
  });
}

export interface Pulled {
  readonly summary: PullSummary;
  /** The relay said there was no page after the last one read. */
  readonly complete: boolean;
}

export async function pullToEnd(deps: SyncDeps, opts: { readonly dryRun?: boolean } = {}): Promise<Pulled> {
  const group = deps.crypto.group();
  const dryRun = opts.dryRun === true;
  // Without a registered group there is nothing to pull from.
  if (group === null || deps.crypto.pendingBootstrap() !== null) {
    return { summary: dryRun ? { ...NOTHING, preview: [] } : NOTHING, complete: false };
  }
  const held = (await deps.store.sync.pending()).map((entry) => entry.header);
  const admission = createAdmission(await deps.store.ops.groupOps(), group.recovery.signPublicKey, held);
  const run: Run = { admission, created: new Set(), fetched: new Set() };
  const { summary, complete } = await pullPages(deps, run, dryRun);
  if (dryRun) return { summary, complete };
  const released = await release(deps, run);
  // A released op may be a KeyEpoch that waited for its signer.
  if (released > 0) await absorbKeyEpochs(deps);
  if (complete) {
    await recordCaughtUp(deps);
    // Last, and never per page: only the whole log says who is still trusted.
    await rekeyIfNeeded({ ...deps, joinPending: deps.joinPending ?? (() => false) });
  }
  return { summary: { ...summary, released }, complete };
}

export async function pull(deps: SyncDeps, opts: { readonly dryRun?: boolean } = {}): Promise<PullSummary> {
  return (await pullToEnd(deps, opts)).summary;
}
