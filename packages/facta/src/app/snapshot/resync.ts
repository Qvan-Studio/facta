import { isMemoryOp, type Op, type OpType } from "../../core/op/types.ts";
import type { IgnoredAfterResync, PendingEntry } from "../../core/ports/index.ts";
import { opRefs } from "../../core/reduce/component.ts";
import { RESYNC_GAP_MS } from "../../core/sync/snapshot-policy.ts";
import { reduceComponent } from "../../core/reduce/reduce-component.ts";
import type { ComponentState } from "../../core/reduce/state.ts";
import { readValue } from "./state.ts";
import { KEYS, type SnapshotDeps } from "./types.ts";

/*
 * Resync merges into the store, so the unpushed local ops stay in the outbox and are re-reduced by
 * the ordinary apply. This remembers them before the snapshot and the tail arrive, and afterwards
 * records the ones the reducer ignores because their chain was forgotten in the gap. The excerpt
 * is taken first: the reducer drops the content of a version it forgets.
 */

const EXCERPT_CHARS = 60;

interface Candidate {
  readonly opId: string;
  readonly opType: OpType;
  readonly excerpt: string;
}

const excerptOf = (op: Op): string => Array.from(op.content?.text ?? "").slice(0, EXCERPT_CHARS).join("");

export async function recordCandidates(deps: SnapshotDeps): Promise<void> {
  const total = await deps.store.sync.outboxCount(deps.localDeviceId);
  if (total === 0) return;
  const outbox = await deps.store.sync.outbox(deps.localDeviceId, total);
  const earlier = (await readValue<Candidate[]>(deps.store, KEYS.resyncCandidates)) ?? [];
  const known = new Set(earlier.map((c) => c.opId));
  const added = outbox
    .filter((entry) => !known.has(entry.opId))
    .map(({ op }) => ({ opId: op.opId, opType: op.structure.type, excerpt: excerptOf(op) }));
  const next = JSON.stringify([...earlier, ...added]);
  await deps.store.transact((tx) => tx.sync.setValue(KEYS.resyncCandidates, next));
}

/**
 * Before anything is pulled or pushed, while the unpushed ops are still unpushed: remembers them
 * when a bootstrap is wanted (asked for, left over from an earlier cycle, or due after a long gap).
 * A new device needs none: nobody can have forgotten a chain it has not pushed yet.
 */
export async function noteGap(deps: SnapshotDeps, forced = false): Promise<void> {
  if (forced || (await readValue<unknown>(deps.store, KEYS.applying)) !== null) return recordCandidates(deps);
  const lastPullAt = await readValue<number>(deps.store, KEYS.lastPullAt);
  if (lastPullAt !== null && deps.clock.wallMs() - lastPullAt > RESYNC_GAP_MS) await recordCandidates(deps);
}

/** The opId of the Forget that made the reducer ignore `opId`, if one did. */
function forgottenBy(state: ComponentState, opId: string, refs: readonly string[]): string | null {
  const concurrent = state.forgottenConcurrent.find((entry) => entry.versionId === opId);
  if (concurrent !== undefined) return concurrent.forgetOpId;
  const link = state.droppedLinks.find((entry) => entry.opId === opId);
  if (link !== undefined) return link.forgetOpId;
  if (!state.ignored.some((entry) => entry.opId === opId && entry.reason === "target-forgotten")) return null;
  return state.versions.find((v) => refs.includes(v.id) && v.forgottenBy !== null)?.forgottenBy ?? null;
}

/**
 * A held op that may yet turn out to be the Forget of one of these ids. One whose parts have not
 * been opened could be anything but a trust op.
 */
const mayForget = ({ op, header, reason }: PendingEntry, ids: ReadonlySet<string>): boolean =>
  op === null
    ? header.trustType === undefined && reason.kind !== "unsupported-type"
    : op.structure.type === "forget/v1" && opRefs(op).some((id) => ids.has(id));

/** What to list for `candidate`; "wait" while its Forget may still be held; null for nothing. */
async function examine(
  deps: SnapshotDeps,
  candidate: Candidate,
  held: readonly PendingEntry[],
): Promise<IgnoredAfterResync | "wait" | null> {
  const refs = (await deps.store.ops.header(candidate.opId))?.refs ?? [];
  const [first] = refs;
  if (first === undefined) return null; // a group op
  const ops = await deps.store.ops.forComponent(first);
  if (!ops.some(isMemoryOp)) return null;
  const own = ops.find((op) => op.opId === candidate.opId);
  if (own === undefined) return null;
  const forgetOpId = forgottenBy(reduceComponent(ops), candidate.opId, opRefs(own));
  const forget = ops.find((op) => op.opId === forgetOpId);
  if (forget === undefined) {
    const ids = new Set(ops.flatMap(opRefs));
    return held.some((entry) => mayForget(entry, ids)) ? "wait" : null;
  }
  // A Forget this device wrote itself is not news to its user.
  if (forget.deviceId === deps.localDeviceId) return null;
  const { opId: id, deviceId, hlc } = forget;
  return { ...candidate, forgetOpId: id, forgottenBy: deviceId, forgottenAt: hlc, recordedAt: deps.clock.wallMs() };
}

/** After a pull that reached the last page. Does nothing unless a resync left candidates. */
export async function finishResync(deps: SnapshotDeps): Promise<void> {
  const candidates = await readValue<Candidate[]>(deps.store, KEYS.resyncCandidates);
  if (candidates === null) return;
  const held = await deps.store.sync.pending();
  const ignored: IgnoredAfterResync[] = [];
  const waiting: Candidate[] = [];
  for (const candidate of candidates) {
    const found = await examine(deps, candidate, held);
    if (found === "wait") waiting.push(candidate);
    else if (found !== null) ignored.push(found);
  }
  await deps.store.transact((tx) => {
    for (const entry of ignored) tx.sync.recordIgnoredAfterResync(entry);
    tx.sync.setValue(KEYS.resyncCandidates, waiting.length === 0 ? "" : JSON.stringify(waiting));
  });
}
