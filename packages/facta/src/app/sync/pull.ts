import { decodeHlc, isAheadOfLocal } from "../../core/hlc.ts";
import type { Frontier } from "../../core/op/types.ts";
import { advanceFrontier } from "../../core/sync/frontier.ts";
import type { Run } from "./classify.ts";
import { commitOutcomes } from "./commit.ts";
import { openPage } from "./page.ts";
import { release } from "./release.ts";
import { createAdmission } from "./trust.ts";
import type { Outcome, PreviewEntry, PullSummary, SyncDeps } from "./types.ts";

/* Everything after the persisted frontier: verify, open, hold or apply, page by page. */

const PAGE_LIMIT = 1000;
const EXCERPT_UNITS = 80;

const NOTHING: PullSummary = { applied: 0, held: 0, rejected: 0, released: 0 };

/**
 * An unverified header counts only up to the drift cap: a forged one far ahead would otherwise
 * move the frontier past every real header of that device.
 */
function counted(deps: SyncDeps, outcome: Outcome): boolean {
  const verified =
    outcome.kind === "apply" ||
    (outcome.kind === "skip" && outcome.verified) ||
    (outcome.kind === "hold" && outcome.reason.kind !== "unknown-signer") ||
    (outcome.kind === "reject" && (outcome.why === "invalid-part" || outcome.why === "trust-fields"));
  if (verified) return true;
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

async function pullPages(deps: SyncDeps, run: Run, dryRun: boolean): Promise<PullSummary> {
  let summary = NOTHING;
  const previews: PreviewEntry[] = [];
  const seen = new Map<string, string>();
  let since = await deps.store.sync.pullFrontier();
  for (;;) {
    const page = await deps.transport.pullHeaders(since, PAGE_LIMIT);
    const pending = new Map((await deps.store.sync.pending()).map((entry) => [entry.opId, entry]));
    const { outcomes, error } = await openPage(deps, { run, pending, seen }, page.headers);
    const headers = outcomes.filter((o) => counted(deps, o)).map((o) => o.header);
    const frontier = advanceFrontier(since, headers);
    if (!dryRun) await commitOutcomes(deps, { outcomes, previous: pending, frontier });
    if (error !== undefined) throw error;
    summary = tally(summary, outcomes);
    if (dryRun) previews.push(...outcomes.flatMap(preview));
    // A relay that repeats itself would otherwise keep us here.
    if (!page.more || !moved(since, frontier)) break;
    since = frontier;
  }
  return dryRun ? { ...summary, preview: previews } : summary;
}

export async function pull(deps: SyncDeps, opts: { readonly dryRun?: boolean } = {}): Promise<PullSummary> {
  const group = deps.crypto.group();
  const dryRun = opts.dryRun === true;
  // Without a registered group there is nothing to pull from.
  if (group === null || deps.crypto.pendingBootstrap() !== null) return dryRun ? { ...NOTHING, preview: [] } : NOTHING;
  const admission = createAdmission(await deps.store.ops.groupOps(), group.recovery.signPublicKey);
  const run: Run = { admission, created: new Set(), fetched: new Set() };
  const summary = await pullPages(deps, run, dryRun);
  if (dryRun) return summary;
  return { ...summary, released: await release(deps, run) };
}
