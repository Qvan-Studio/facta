import type { PendingEntry } from "../../core/ports/index.ts";
import { classify, type Run } from "./classify.ts";
import { commitOutcomes } from "./commit.ts";
import { fetchAndOpen, openEnvelope } from "./fetch-and-open.ts";
import { mayWriteAs, signerOf } from "./trust.ts";
import type { Outcome, SyncDeps } from "./types.ts";
import { forbidden } from "./verify-header.ts";

/* Another look at held ops, round after round until one applies nothing. */

/** Null while nothing can have changed for this entry. */
async function retry(deps: SyncDeps, run: Run, entry: PendingEntry): Promise<Outcome | null> {
  const { header, op, envelope } = entry;
  if (!run.admission.isKnown(signerOf(header))) return null;
  // Held before its signer was known: the check `screen` makes for a known one still has to run.
  if (!mayWriteAs(header, run.admission)) return forbidden(header);
  if (op !== null && envelope !== null) return classify(deps, run, { kind: "opened", header, op, envelope });
  if (envelope !== null) return classify(deps, run, openEnvelope(deps, envelope));
  if (run.fetched.has(entry.opId)) return null;
  run.fetched.add(entry.opId);
  return classify(deps, run, await fetchAndOpen(deps, header));
}

interface Round {
  readonly outcomes: readonly Outcome[];
  readonly previous: ReadonlyMap<string, PendingEntry>;
  readonly error?: unknown;
}

async function round(deps: SyncDeps, run: Run): Promise<Round> {
  const nowMs = deps.clock.wallMs();
  const entries = await deps.store.sync.pending();
  const previous = new Map(entries.map((entry) => [entry.opId, entry]));
  const outcomes: Outcome[] = [];
  for (const entry of entries.filter((e) => e.nextAttemptAt <= nowMs)) {
    try {
      const outcome = await retry(deps, run, entry);
      if (outcome !== null) outcomes.push(outcome);
    } catch (error) {
      return { outcomes, previous, error };
    }
  }
  return { outcomes, previous };
}

/** How many held ops were applied. */
export async function release(deps: SyncDeps, run: Run): Promise<number> {
  let released = 0;
  for (;;) {
    const { outcomes, previous, error } = await round(deps, run);
    const applied = outcomes.filter((o) => o.kind === "apply").length;
    if (outcomes.length > 0) await commitOutcomes(deps, { outcomes, previous, releasing: true });
    if (error !== undefined) throw error;
    released += applied;
    if (applied === 0) return released;
  }
}
