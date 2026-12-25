import {
  b64uEncode,
  canonicalBytes,
  encodeSnapshot,
  encodeSnapshotHeads,
  manifestSigningBytes,
  MAX_SNAPSHOT_BYTES,
  merkleLeaf,
  merkleRootOfLeaves,
  type OpHeader,
  type SnapshotBlob,
  type SnapshotHeadRef,
  type SnapshotManifest,
} from "@qvan-studio/facta-protocol";
import { decodeHlc, encodeHlc } from "../../core/hlc.ts";
import { newUuidV7 } from "../../core/op/ids.ts";
import { isMemoryOp, type Op } from "../../core/op/types.ts";
import {
  ClockAheadError,
  CryptoError,
  TransportError,
  type AppliedEnvelope,
  type SnapshotListing,
  type TransportErrorKind,
} from "../../core/ports/index.ts";
import { partitionComponents } from "../../core/reduce/component.ts";
import { reduceComponent } from "../../core/reduce/reduce-component.ts";
import { reduceGroup } from "../../core/reduce/reduce-group.ts";
import { advanceFrontier } from "../../core/sync/frontier.ts";
import { shouldProduce } from "../../core/sync/snapshot-policy.ts";
import { markHandled } from "./handled.ts";
import { breathe, readValue, writeValues } from "./state.ts";
import { KEYS, type LastSeenSnapshot, type SnapshotDeps } from "./types.ts";
import { checkListing } from "./verify.ts";

/*
 * Makes a snapshot of what this replica has applied and the relay holds, signs it and uploads it.
 * It carries no materialized state: the heads are reduced here from exactly the ops it includes,
 * because an unpushed local op must not change which of them a receiver is told to fetch.
 */

const PAGE = 1000;
const DAY_MS = 86_400_000;
const JITTER_MS = 6 * 3_600_000;
/** After an upload that failed in passing and was given no wait. */
const RETRY_MS = 3_600_000;
const PASSING: ReadonlySet<TransportErrorKind> = new Set(["offline", "rate-limited", "server"]);
/** Uploads that began and did not finish, in a row, before this device stops sending them. */
const MAX_UPLOADS = 5;

async function included(deps: SnapshotDeps): Promise<AppliedEnvelope[]> {
  const all: AppliedEnvelope[] = [];
  let after: Op | null = null;
  for (;;) {
    const page: readonly AppliedEnvelope[] = await deps.store.sync.snapshotEnvelopes(after, PAGE);
    all.push(...page);
    if (page.length < PAGE) return all;
    after = (page.at(-1) as AppliedEnvelope).op;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * Heads of the included ops: every live one, and an expired one whose content is still held. One
 * whose content this device dropped (retention) is never offered.
 */
async function headRefs(store: SnapshotDeps["store"], entries: readonly AppliedEnvelope[]): Promise<SnapshotHeadRef[]> {
  const byId = new Map(entries.map((entry) => [entry.op.opId, entry]));
  const refs: SnapshotHeadRef[] = [];
  const components = partitionComponents(entries.map((entry) => entry.op));
  for (const [index, ops] of components.entries()) {
    await breathe(index);
    if (!ops.some(isMemoryOp)) continue;
    for (const chain of reduceComponent(ops).chains) {
      const head = byId.get(chain.headId) as AppliedEnvelope;
      if (chain.expired && head.op.content === null) continue;
      if (head.op.content === null && (await store.ops.header(chain.headId))?.bodyDropped === true) continue;
      refs.push({ opId: chain.headId, contentHash: head.envelope.header.contentHash });
    }
  }
  return refs;
}

async function rootOf(headers: readonly OpHeader[]): Promise<string> {
  const leaves: Uint8Array[] = [];
  for (const [index, header] of headers.entries()) {
    await breathe(index);
    leaves.push(merkleLeaf(canonicalBytes(header)));
  }
  return b64uEncode(merkleRootOfLeaves(leaves));
}

async function build(deps: SnapshotDeps, entries: readonly AppliedEnvelope[]): Promise<SnapshotBlob> {
  const headers = entries.map((entry) => entry.envelope.header);
  const created = deps.clock.now();
  const snapshotId = newUuidV7(created.wallMs, deps.clock.randomBytes(10));
  const plaintext = encodeSnapshotHeads(await headRefs(deps.store, entries));
  const heads = deps.crypto.seal({ opId: snapshotId, part: "snapshot-heads", plaintext });
  const manifest: SnapshotManifest = {
    v: 1,
    snapshotId,
    syncGroupId: deps.currentSyncGroupId(),
    producerDeviceId: deps.localDeviceId,
    createdHlc: encodeHlc(created),
    frontier: advanceFrontier({}, headers),
    headerCount: headers.length,
    merkleRoot: await rootOf(headers),
    heads: { sha256: deps.crypto.hash(heads), size: heads.length },
  };
  return {
    manifest,
    signature: deps.crypto.sign(manifestSigningBytes(manifest)),
    headers,
    structures: entries.map((entry) => b64uEncode(entry.envelope.structureCiphertext)),
    heads: b64uEncode(heads),
  };
}

export interface Produced {
  readonly snapshotId: string;
  readonly headerCount: number;
}

/** A snapshot that cannot be built: logged, and shown by `facta status` until it is moot. */
async function noteFailure(deps: SnapshotDeps, why: string): Promise<void> {
  await writeValues(deps.store, { [KEYS.lastProduceError]: why });
  deps.log({ event: "snapshot-skipped", why });
}

/** Builds and uploads one, whatever the trigger says. Null with nothing to include or too much. */
export async function produceSnapshot(deps: SnapshotDeps, maxBytes = MAX_SNAPSHOT_BYTES): Promise<Produced | null> {
  const entries = await included(deps);
  if (entries.length === 0) return null;
  const blob = await build(deps, entries);
  const bytes = encodeSnapshot(blob);
  if (bytes.length > maxBytes) {
    await noteFailure(deps, "too-large");
    return null;
  }
  const { snapshotId, headerCount, createdHlc } = blob.manifest;
  await deps.transport.putSnapshot(snapshotId, bytes);
  await writeValues(deps.store, {
    [KEYS.lastSeen]: { id: snapshotId, headerCount, createdWallMs: decodeHlc(createdHlc).wallMs },
    [KEYS.lastProducedAt]: deps.clock.wallMs(),
    [KEYS.lastProduceError]: null,
    [KEYS.uploadFailures]: null,
  });
  await markHandled(deps, [snapshotId], "produced");
  deps.log({ event: "snapshot-produced" });
  return { snapshotId, headerCount };
}

/** A listing is the relay's word: only one that a device trusted here signed counts as seen. */
async function genuine(deps: SnapshotDeps, listed: readonly SnapshotListing[]): Promise<SnapshotListing[]> {
  const recoveryKey = deps.crypto.group()?.recovery.signPublicKey ?? "";
  const trusted = new Set(reduceGroup(await deps.store.ops.groupOps(), recoveryKey).trust.trusted);
  const ctx = { crypto: deps.crypto, syncGroupId: deps.currentSyncGroupId(), recoveryKey, isRemoved: () => false };
  return listed.filter((s) => trusted.has(s.manifest.producerDeviceId) && checkListing(s, ctx) === null);
}

async function due(deps: SnapshotDeps, lastSeen: LastSeenSnapshot | null): Promise<boolean> {
  const { count, firstHlc } = await deps.store.sync.snapshotStats();
  if (firstHlc === null) return false;
  const firstOpWallMs = decodeHlc(firstHlc).wallMs;
  return shouldProduce({ appliedOpCount: count, lastSeen, firstOpWallMs, nowMs: deps.clock.wallMs() });
}

/**
 * What the relay lists, added to what this device remembers. Count and age are compared apart: a
 * newer snapshot with no more headers still resets the age.
 */
async function seenNow(deps: SnapshotDeps, lastSeen: LastSeenSnapshot | null): Promise<LastSeenSnapshot | null> {
  const listed = await genuine(deps, await deps.transport.latestSnapshots());
  const nowMs = deps.clock.wallMs();
  let seen = lastSeen;
  for (const { id, manifest } of listed) {
    const createdWallMs = Math.min(decodeHlc(manifest.createdHlc).wallMs, nowMs);
    const newer = seen === null || createdWallMs > seen.createdWallMs;
    seen = {
      id: newer ? id : (seen as LastSeenSnapshot).id,
      headerCount: Math.max(manifest.headerCount, seen?.headerCount ?? 0),
      createdWallMs: Math.max(createdWallMs, seen?.createdWallMs ?? 0),
    };
  }
  if (seen !== lastSeen) await writeValues(deps.store, { [KEYS.lastSeen]: seen });
  return seen;
}

function jitterMs(deps: SnapshotDeps): number {
  const [a = 0, b = 0] = deps.clock.randomBytes(2);
  return Math.floor(((a * 256 + b) / 65_536) * JITTER_MS);
}

/** The remembered one, never dated past now: a clock that ran ahead would stop the age trigger. */
async function remembered(deps: SnapshotDeps): Promise<LastSeenSnapshot | null> {
  const stored = await readValue<LastSeenSnapshot>(deps.store, KEYS.lastSeen);
  const nowMs = deps.clock.wallMs();
  if (stored === null || stored.createdWallMs <= nowMs) return stored;
  const capped = { ...stored, createdWallMs: nowMs };
  await writeValues(deps.store, { [KEYS.lastSeen]: capped });
  return capped;
}

const uploadFailures = async (deps: SnapshotDeps): Promise<number> =>
  (await readValue<number>(deps.store, KEYS.uploadFailures)) ?? 0;

/** `facta sync --resync`: uploads that were given up, or are waiting, are tried again. */
export async function retryUploads(deps: SnapshotDeps): Promise<void> {
  if ((await uploadFailures(deps)) === 0) return;
  await writeValues(deps.store, { [KEYS.uploadFailures]: null, [KEYS.nextProduceAt]: null });
}

/**
 * What to remember of a refused or failed upload. A transfer that began and did not finish, and any
 * refusal that lasts, keep the day `attempt` set and are shown by `facta status`: rebuilding sooner
 * would not help. A passing failure is tried after an hour, or when the relay says.
 */
async function noteUploadError(deps: SnapshotDeps, error: TransportError): Promise<void> {
  deps.log({ event: "snapshot-skipped", why: error.kind });
  if (error.interrupted !== undefined) {
    const failures = (await uploadFailures(deps)) + 1;
    const why = failures >= MAX_UPLOADS ? "upload-given-up" : "upload-too-slow";
    return writeValues(deps.store, { [KEYS.uploadFailures]: failures, [KEYS.lastProduceError]: why });
  }
  // One upload at a time per group and four in all: a 429 says when to come back.
  const wait = error.retryAfterMs ?? (PASSING.has(error.kind) ? RETRY_MS : undefined);
  if (wait !== undefined) {
    await writeValues(deps.store, { [KEYS.nextProduceAt]: deps.clock.wallMs() + Math.min(wait, DAY_MS) });
  }
  if (!PASSING.has(error.kind)) await writeValues(deps.store, { [KEYS.lastProduceError]: error.kind });
}

async function attempt(deps: SnapshotDeps): Promise<void> {
  const lastSeen = await remembered(deps);
  if (!(await due(deps, lastSeen)) || !(await due(deps, await seenNow(deps, lastSeen)))) {
    await writeValues(deps.store, { [KEYS.lastProduceError]: null, [KEYS.uploadFailures]: null });
    return;
  }
  // Set before the work, so a failure does not repeat it at every cycle.
  await writeValues(deps.store, { [KEYS.nextProduceAt]: deps.clock.wallMs() + DAY_MS + jitterMs(deps) });
  if ((await uploadFailures(deps)) >= MAX_UPLOADS) return;
  try {
    await produceSnapshot(deps);
  } catch (error) {
    if (!(error instanceof TransportError)) throw error;
    await noteUploadError(deps, error);
  }
}

/** A code, never a message: an error's text could carry what the store holds. */
function codeOf(error: unknown): string {
  if (error instanceof ClockAheadError) return "clock-ahead";
  return error instanceof CryptoError ? error.code : "build-failed";
}

/** After a sync cycle. Never fails it: a relay that refuses, or a snapshot that cannot be built. */
export async function maybeProduce(deps: SnapshotDeps): Promise<void> {
  if (deps.crypto.group() === null || deps.crypto.pendingBootstrap() !== null) return;
  const next = await readValue<number>(deps.store, KEYS.nextProduceAt);
  const wait = next === null ? 0 : next - deps.clock.wallMs();
  // Longer than any wait set here: the clock ran ahead when it was stored.
  if (wait > 0 && wait <= DAY_MS + JITTER_MS) return;
  try {
    await attempt(deps);
  } catch (error) {
    if (error instanceof TransportError) deps.log({ event: "snapshot-skipped", why: error.kind });
    else await noteFailure(deps, codeOf(error));
  }
}
