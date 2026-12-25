import { decodeSnapshot, MAX_SNAPSHOT_BYTES } from "@qvan-studio/facta-protocol";
import { decodeHlc } from "../../core/hlc.ts";
import { TransportError, type SnapshotListing, type TransportErrorKind } from "../../core/ports/index.ts";
import { reduceGroup } from "../../core/reduce/reduce-group.ts";
import { chooseSnapshot, RESYNC_GAP_MS, shouldBootstrap } from "../../core/sync/snapshot-policy.ts";
import { applySnapshot } from "./apply.ts";
import { dropListingRejection, forgetRejections, isRejection, markHandled, noteRejection, pruneHandled } from "./handled.ts";
import { noteGap, recordCandidates } from "./resync.ts";
import { readValue, writeValues } from "./state.ts";
import { KEYS, type PendingBootstrap, type SnapshotDeps, type SnapshotRejection, type VerifiedSnapshot } from "./types.ts";
import { checkListing, verifySnapshot, type VerifyContext } from "./verify.ts";

/*
 * Whether to take a snapshot before a pull, and taking it: the better listed one, else the other.
 * A snapshot only saves work, so a relay that will not hand it over never stops the sync: what is
 * unfinished is tried again on later cycles. A listed id is given up after `MAX_ATTEMPTS` failed
 * downloads without progress. A transfer that began and did not finish is one; a relay that cannot
 * be reached and a rate limit are not, nor is a failed listing. A snapshot this device cannot check
 * is not rejected: a local key failure never counts, and an epoch that has not arrived counts like a
 * failed download, so the tail pull has several cycles to bring its key.
 */

const MAX_ATTEMPTS = 5;
/** Failures that say nothing about the snapshot, unless a transfer of it had begun. */
const NOT_ITS_FAULT: ReadonlySet<TransportErrorKind> = new Set(["offline", "rate-limited"]);

const countsAgainst = (error: TransportError): boolean => error.interrupted !== undefined || !NOT_ITS_FAULT.has(error.kind);

async function contextOf(deps: SnapshotDeps, recoveryKey: string): Promise<VerifyContext> {
  const { trust } = reduceGroup(await deps.store.ops.groupOps(), recoveryKey);
  const known = new Set(trust.knownSigners);
  const trusted = new Set(trust.trusted);
  return {
    crypto: deps.crypto,
    syncGroupId: deps.currentSyncGroupId(),
    recoveryKey,
    // Added once and no longer trusted. A key this replica has never heard of is not "removed".
    isRemoved: (id) => known.has(id) && !trusted.has(id),
  };
}

/** Not taken and not rejected: tried again on a later cycle. */
interface Missed {
  readonly missed: SnapshotRejection;
  /** Against the listed id's attempts. */
  readonly counts: boolean;
}

type Found = VerifiedSnapshot | { readonly rejected: SnapshotRejection } | Missed;

/** The listing is checked first: nothing that it already rules out is downloaded. */
async function download(deps: SnapshotDeps, listing: SnapshotListing, ctx: VerifyContext): Promise<Found> {
  const early = checkListing(listing, ctx);
  if (early !== null) return { rejected: early };
  let bytes: Uint8Array;
  try {
    bytes = await deps.transport.getSnapshot(listing.id);
  } catch (error) {
    if (error instanceof TransportError) return { missed: "unavailable", counts: countsAgainst(error) };
    throw error;
  }
  let blob: ReturnType<typeof decodeSnapshot>;
  try {
    blob = decodeSnapshot(bytes, MAX_SNAPSHOT_BYTES);
  } catch {
    return { rejected: "schema" };
  }
  const checked = await verifySnapshot(blob, ctx);
  if (!("deferred" in checked)) return checked;
  return { missed: checked.deferred, counts: checked.deferred === "unknown-epoch" };
}

interface Failure {
  readonly why: SnapshotRejection;
  /** The listed ids that failed in a way that counts against them; none counts no attempt. */
  readonly counted: readonly string[];
  /** The listed id the warning is about; null when the listing failed. */
  readonly id: string | null;
  readonly progressed?: boolean;
}

/** Leaves it for a later cycle, or gives the counted ids up. */
async function later(deps: SnapshotDeps, run: PendingBootstrap, { why, counted, id, progressed }: Failure): Promise<void> {
  const attempts = progressed === true ? 0 : run.attempts + (counted.length > 0 ? 1 : 0);
  const givenUp = attempts >= MAX_ATTEMPTS;
  if (givenUp) await markHandled(deps, counted, why);
  await writeValues(deps.store, { [KEYS.applying]: givenUp ? null : { forced: run.forced, attempts } });
  await noteRejection(deps, why, id);
}

async function apply(deps: SnapshotDeps, run: PendingBootstrap, id: string, found: VerifiedSnapshot): Promise<void> {
  // Kept until the whole of it is in, so a half-done one is finished later.
  await writeValues(deps.store, { [KEYS.applying]: run });
  const { stored, error } = await applySnapshot(deps, found);
  if (error !== undefined) {
    if (!(error instanceof TransportError)) throw error;
    const counted = countsAgainst(error) ? [id] : [];
    return later(deps, run, { why: "incomplete", counted, id, progressed: stored > 0 });
  }
  const { snapshotId, headerCount, createdHlc } = found.manifest;
  await markHandled(deps, [id], "applied");
  await writeValues(deps.store, {
    [KEYS.applying]: null,
    [KEYS.lastBootstrapAt]: deps.clock.wallMs(),
    // A producer whose clock runs ahead must not push the next snapshot out past its 30 days.
    [KEYS.lastSeen]: { id: snapshotId, headerCount, createdWallMs: Math.min(decodeHlc(createdHlc).wallMs, deps.clock.wallMs()) },
    [KEYS.lastRejection]: null,
  });
  deps.log({ event: "snapshot-applied" });
}

/** The first listed one that verifies is applied; with none, the tail pull brings everything. */
async function take(deps: SnapshotDeps, run: PendingBootstrap, listed: readonly SnapshotListing[], recoveryKey: string) {
  const ctx = await contextOf(deps, recoveryKey);
  const failed: (Missed & { readonly id: string })[] = [];
  for (const listing of chooseSnapshot(listed)) {
    const found = await download(deps, listing, ctx);
    if ("missed" in found) failed.push({ id: listing.id, ...found });
    else if ("rejected" in found) {
      await markHandled(deps, [listing.id], found.rejected);
      await noteRejection(deps, found.rejected, listing.id);
    } else return apply(deps, run, listing.id, found);
  }
  const [first] = failed;
  if (first !== undefined) {
    const counted = failed.filter(({ counts }) => counts).map(({ id }) => id);
    return later(deps, run, { why: first.missed, counted, id: first.id });
  }
  if (listed.length === 0) await dropListingRejection(deps);
  await writeValues(deps.store, { [KEYS.applying]: null });
}

/** Listed and not dealt with yet; a resync asks for the applied and produced ones again too. */
async function candidates(deps: SnapshotDeps, forced: boolean): Promise<readonly SnapshotListing[]> {
  const listed = await deps.transport.latestSnapshots();
  const handled = await pruneHandled(deps, listed);
  return listed.filter(({ id }) => {
    const as = handled[id];
    return as === undefined || (forced && !isRejection(as));
  });
}

const newestWallMs = (listed: readonly SnapshotListing[]): number | null =>
  listed.length === 0 ? null : Math.max(...listed.map((s) => decodeHlc(s.manifest.createdHlc).wallMs));

/** Before a pull. `forced` is `facta sync --resync`. */
export async function maybeBootstrap(deps: SnapshotDeps, { forced = false } = {}): Promise<void> {
  const group = deps.crypto.group();
  if (group === null || deps.crypto.pendingBootstrap() !== null) return;
  await noteGap(deps);
  if (forced) await forgetRejections(deps);
  const nowMs = deps.clock.wallMs();
  const lastPullAtMs = await readValue<number>(deps.store, KEYS.lastPullAt);
  const hasForeignOps = await deps.store.sync.hasForeignOps(deps.localDeviceId);
  const pending = forced ? null : await readValue<PendingBootstrap>(deps.store, KEYS.applying);
  const run = { forced: forced || pending?.forced === true, attempts: pending?.attempts ?? 0 };
  const asked = forced || pending !== null;
  const gap = { hasForeignOps, lastPullAtMs, nowMs, forced: asked };
  // Ask the relay only when some listing could make the answer yes.
  if (!shouldBootstrap({ ...gap, newestSnapshotWallMs: nowMs })) return;
  let listed: readonly SnapshotListing[];
  try {
    listed = await candidates(deps, run.forced);
  } catch (error) {
    if (!(error instanceof TransportError)) throw error;
    // A new device asks again next cycle by itself; a resync or a long gap would be forgotten.
    const stale = lastPullAtMs !== null && nowMs - lastPullAtMs > RESYNC_GAP_MS;
    return asked || stale ? later(deps, run, { why: "unavailable", counted: [], id: null }) : undefined;
  }
  if (!shouldBootstrap({ ...gap, newestSnapshotWallMs: newestWallMs(listed) })) return;
  await recordCandidates(deps);
  await take(deps, run, listed, group.recovery.signPublicKey);
}
