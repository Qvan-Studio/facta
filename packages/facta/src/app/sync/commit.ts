import { decodeHlc, MAX_DRIFT_MS } from "../../core/hlc.ts";
import { isMemoryOp, type Frontier, type Op } from "../../core/op/types.ts";
import type { PendingEntry, StoreTx } from "../../core/ports/index.ts";
import { applyOpsInTx } from "../apply-ops.ts";
import { CAUGHT_UP_GROUP, LOST_STRUCTURE_RETRY_MS } from "../retention.ts";
import type { Outcome, SyncDeps } from "./types.ts";

/* The one place a pull or a snapshot writes: one transaction, then the clock and the embed queue. */

const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 3_600_000;

/** When a held op is worth another look. Only a missing body costs a request, so only it backs off. */
function nextAttemptAt(reason: PendingEntry["reason"], op: Op | null, nowMs: number): number {
  if (reason.kind === "clock-ahead" && op !== null) return decodeHlc(op.hlc).wallMs - MAX_DRIFT_MS;
  if (reason.kind !== "awaiting-body") return nowMs;
  if (reason.part === "structure" && reason.lastError === "gone") return nowMs + LOST_STRUCTURE_RETRY_MS;
  if (reason.attempts <= 1) return nowMs;
  return nowMs + Math.min(RETRY_BASE_MS * 2 ** (reason.attempts - 2), RETRY_MAX_MS);
}

/** The pending row for a held outcome; `previous` keeps its age and its attempt count. */
export function heldEntry(
  outcome: Extract<Outcome, { kind: "hold" }>,
  previous: PendingEntry | undefined,
  nowMs: number,
): PendingEntry {
  const { header, op, envelope } = outcome;
  const reason =
    outcome.reason.kind === "awaiting-body" && previous?.reason.kind === "awaiting-body"
      ? { ...outcome.reason, attempts: previous.reason.attempts + 1 }
      : outcome.reason;
  return {
    opId: header.opId,
    deviceId: header.deviceId,
    header,
    op,
    envelope,
    reason,
    firstSeenAt: previous?.firstSeenAt ?? nowMs,
    nextAttemptAt: nextAttemptAt(reason, op, nowMs),
  };
}

export interface Commit {
  readonly outcomes: readonly Outcome[];
  readonly previous: ReadonlyMap<string, PendingEntry>;
  /** Set by a pull: the frontier over the headers of these outcomes. */
  readonly frontier?: Frontier;
  /** Set by a release: a rejected op was a held one, so its row goes. */
  readonly releasing?: boolean;
}

interface Written {
  readonly nowMs: number;
  /** Ops whose missing content the reduced state accounts for. */
  readonly explained: ReadonlySet<string>;
}

function writeOutcome(tx: StoreTx, commit: Commit, outcome: Outcome, { nowMs, explained }: Written): void {
  const { header } = outcome;
  const { opId, deviceId } = header;
  if (outcome.kind === "apply") {
    // The content ciphertext is not kept: the op has the content, and forget must be able to drop it.
    tx.sync.saveEnvelope(opId, { ...outcome.envelope, contentCiphertext: null });
    // Never push back what came from the relay, even under this device's own id.
    tx.sync.setPushState([opId], "complete");
    tx.sync.removePending(opId);
  } else if (outcome.kind === "hold") {
    tx.sync.putPending(heldEntry(outcome, commit.previous.get(opId), nowMs));
  } else if (outcome.kind === "reject") {
    tx.sync.recordRejected({ opId, deviceId, why: outcome.why, at: nowMs });
    if (commit.releasing === true) tx.sync.removePending(opId);
  }
}

/** Content the relay says is gone is recorded until the log explains why it went. */
function recordGone(tx: StoreTx, outcome: Outcome, { nowMs, explained }: Written): void {
  if ((outcome.kind !== "apply" && outcome.kind !== "hold") || outcome.gone !== true) return;
  const { opId, deviceId } = outcome.header;
  // Anyone can put a header of an unknown signer on the relay, and only a memory op is explained.
  if (outcome.kind === "hold" && outcome.reason.kind === "unknown-signer") return;
  if (outcome.op !== null && !isMemoryOp(outcome.op)) return;
  if (!explained.has(opId)) tx.sync.recordContentGone(opId, deviceId, nowMs);
}

function report(deps: SyncDeps, commit: Commit): void {
  for (const outcome of commit.outcomes) {
    const { opId, deviceId } = outcome.header;
    if (outcome.kind === "reject") deps.log({ event: "rejected", opId, deviceId, why: outcome.why });
    // A release looks at the same held ops every cycle: they are logged when first held.
    else if (outcome.kind === "hold" && !commit.previous.has(opId)) {
      deps.log({ event: "held", opId, deviceId, why: outcome.reason.kind });
    }
  }
}

export async function commitOutcomes(deps: SyncDeps, commit: Commit): Promise<void> {
  const ops = commit.outcomes.flatMap((o) => (o.kind === "apply" ? [o.op] : []));
  const nowMs = deps.clock.wallMs();
  await deps.store.transact((tx) => {
    const { states } = applyOpsInTx(tx, ops);
    const written = { nowMs, explained: new Set<string>(states.flatMap((state) => state.contentToDrop)) };
    for (const outcome of commit.outcomes) {
      writeOutcome(tx, commit, outcome, written);
      recordGone(tx, outcome, written);
    }
    if (commit.frontier !== undefined) tx.sync.setPullFrontier(commit.frontier);
    // Until a pull reaches its last page, a later op may undo what these say (app/sync/pull.ts).
    // That holds for a page and for what a snapshot brings.
    tx.sync.setValue(CAUGHT_UP_GROUP, "");
  });
  report(deps, commit);
  // Only applied ops are observed: a held one must not drag the clock forward.
  for (const op of ops) deps.clock.observe(decodeHlc(op.hlc));
  if (ops.length > 0) deps.afterCommit();
}
