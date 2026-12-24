import { trustFieldsFor, type OpHeader } from "../../core/op/header.ts";
import { isMemoryOp, type OpType } from "../../core/op/types.ts";
import { TransportError, type BodyPart, type OutboxEntry, type PushResult } from "../../core/ports/index.ts";
import { absorbKeyEpochs } from "../key-epochs.ts";
import { NEVER_UPLOADED } from "../retention.ts";
import { isTrust, nextUnit } from "./push-cut.ts";
import { sealOp } from "./seal.ts";
import type { PushSummary, SyncDeps } from "./types.ts";

/*
 * unsealed -> sealed -> headers-pushed -> complete, persisted after every step, so a crash resumes
 * where it was. Headers before bodies: the relay checks a body against its signed header.
 */

const BATCH = 100; // the outbox page and the headers per request

/** Ops that carry no memory and whose arrival lets a relay delete go out. */
const REMOVALS: ReadonlySet<OpType> = new Set(["forget/v1", "trim/v1", "expire/v1"]);

const isOverQuota = (error: unknown): boolean => error instanceof TransportError && error.kind === "over-quota";

type Sealed = OutboxEntry & { readonly envelope: NonNullable<OutboxEntry["envelope"]> };

async function sealAll(deps: SyncDeps, entries: readonly OutboxEntry[]): Promise<Sealed[]> {
  const sealed: Sealed[] = [];
  for (const entry of entries) {
    if (entry.state !== "unsealed" && entry.envelope !== null) {
      sealed.push({ ...entry, envelope: entry.envelope });
      continue;
    }
    const envelope = sealOp(deps, entry.op);
    await deps.store.transact((tx) => {
      tx.sync.saveEnvelope(entry.opId, envelope);
      tx.sync.setPushState([entry.opId], "sealed");
    });
    sealed.push({ ...entry, state: "sealed", envelope });
  }
  return sealed;
}

/**
 * A header the relay has another version of is a bug, and one it refuses from a key this device no
 * longer signs with stays refused: recorded, never retried.
 */
async function recordConflict(deps: SyncDeps, opId: string): Promise<void> {
  const at = deps.clock.wallMs();
  await deps.store.transact((tx) => {
    tx.sync.setPushState([opId], "conflict");
    tx.sync.recordRejected({ opId, deviceId: deps.localDeviceId, why: "conflict", at });
  });
  deps.log({ event: "push-conflict", opId });
}

/** The header the relay refused for good, if that is what this failure says. */
function refusedForGood(deps: SyncDeps, headers: readonly OpHeader[], error: unknown): OpHeader | undefined {
  if (!(error instanceof TransportError)) return undefined;
  if (error.kind !== "conflict" && error.kind !== "forbidden") return undefined;
  const refused = headers.find((h) => h.opId === error.opId);
  // `forbidden` for an op this device signed says something about the device, not about the op.
  const foreign = refused?.signerKey !== undefined && refused.signerKey !== deps.localDeviceId;
  return error.kind === "conflict" || foreign ? refused : undefined;
}

/** The ids the relay now has, or null after a conflict. */
async function pushHeaderBatch(deps: SyncDeps, headers: readonly OpHeader[]): Promise<ReadonlySet<string> | null> {
  let result: PushResult;
  try {
    result = await deps.transport.pushHeaders(headers);
  } catch (error) {
    const refused = refusedForGood(deps, headers, error);
    if (refused === undefined) throw error;
    await recordConflict(deps, refused.opId);
    return null;
  }
  return new Set([...result.accepted, ...result.duplicate]);
}

/** "gone": another device deleted the content already. "lost": the relay no longer has the header. */
type Put = "sent" | "gone" | "lost";

async function put(deps: SyncDeps, opId: string, part: BodyPart, bytes: Uint8Array): Promise<Put> {
  try {
    await deps.transport.putBody(opId, part, bytes);
    return "sent";
  } catch (error) {
    if (!(error instanceof TransportError)) throw error;
    if (error.kind === "not-found") {
      // It is pushed again next time.
      await deps.store.transact((tx) => tx.sync.setPushState([opId], "sealed"));
      return "lost";
    }
    if (error.kind !== "gone") throw error;
    deps.log({ event: "upload-gone", opId });
    return "gone";
  }
}

/** A trust op needs no content: a full group, which refuses it, has no say over the op. */
async function putContent(deps: SyncDeps, { opId, op }: Sealed, bytes: Uint8Array): Promise<Put> {
  try {
    return await put(deps, opId, "content", bytes);
  } catch (error) {
    if (!isOverQuota(error) || trustFieldsFor(op.structure).trustType === undefined) throw error;
    return "sent";
  }
}

/** The content part, then the op is complete. False when the relay lost the header. */
async function finish(deps: SyncDeps, entry: Sealed, structure: Put): Promise<boolean> {
  const { opId, op, envelope } = entry;
  const { contentCiphertext } = envelope;
  let withheld = false;
  if (structure === "sent") {
    // Content dropped since it was sealed, even since the outbox was read, never leaves: the
    // queued relay delete makes readers get `gone` for it.
    withheld = contentCiphertext === null || ((await deps.store.ops.header(opId))?.contentDropped ?? false);
    if (!withheld && contentCiphertext !== null && (await putContent(deps, entry, contentCiphertext)) === "lost") return false;
  }
  await deps.store.transact((tx) => {
    tx.sync.setPushState([opId], "complete");
    tx.sync.dropContentCiphertext(opId);
    // Its delete is then sent whatever a revival says: there is no copy on the relay to keep.
    if (withheld && isMemoryOp(op)) tx.sync.setValue(NEVER_UPLOADED + opId, "1");
  });
  return true;
}

/** The structures first, then the contents: a refused content keeps no structure of its group away. */
async function uploadGroup(deps: SyncDeps, group: readonly Sealed[]): Promise<boolean> {
  const sent: { readonly entry: Sealed; readonly structure: Put }[] = [];
  for (const entry of group) {
    const structure = await put(deps, entry.opId, "structure", entry.envelope.structureCiphertext);
    if (structure === "lost") return false;
    sent.push({ entry, structure });
  }
  for (const { entry, structure } of sent) {
    if (!(await finish(deps, entry, structure))) return false;
  }
  return true;
}

/** A unit of trust ops goes up as one group, ordinary ops one by one. `lost` ends the upload. */
async function upload(deps: SyncDeps, entries: readonly Sealed[]): Promise<{ pushed: number; lost: boolean }> {
  const [first] = entries;
  if (first === undefined) return { pushed: 0, lost: false };
  const groups = isTrust(first) ? [entries] : entries.map((entry) => [entry]);
  let pushed = 0;
  for (const group of groups) {
    if (!(await uploadGroup(deps, group))) return { pushed, lost: true };
    pushed += group.length;
  }
  return { pushed, lost: false };
}

interface Batch extends PushSummary {
  /** Another batch may follow. */
  readonly more: boolean;
}

/** Pushes the headers not on the relay yet; the ids it has now, or null after a conflict. */
async function pushUnsent(deps: SyncDeps, entries: readonly Sealed[]): Promise<ReadonlySet<string> | null> {
  const onRelay = new Set(entries.filter((e) => e.state === "headers-pushed").map((e) => e.opId));
  const unsent = entries.filter((e) => e.state === "sealed").map((e) => e.envelope.header);
  if (unsent.length === 0) return onRelay;
  const stored = await pushHeaderBatch(deps, unsent);
  if (stored === null) return null;
  const ids = unsent.map((h) => h.opId).filter((id) => stored.has(id));
  await deps.store.transact((tx) => tx.sync.setPushState(ids, "headers-pushed"));
  return new Set([...onRelay, ...ids]);
}

async function pushBatch(deps: SyncDeps): Promise<Batch> {
  const outbox = await deps.store.sync.outbox(deps.localDeviceId, 2 * BATCH);
  const unit = nextUnit(outbox, BATCH);
  const entries = await sealAll(deps, unit);
  const onRelay = await pushUnsent(deps, entries);
  if (onRelay === null) return { pushed: 0, conflicts: 1, more: false };
  const { pushed, lost } = await upload(deps, entries.filter((e) => onRelay.has(e.opId)));
  const left = unit.length < outbox.length || outbox.length === 2 * BATCH;
  return { pushed, conflicts: 0, more: !lost && pushed > 0 && left };
}

/** What a refused group still sends the bodies of: what frees space, and what revokes. */
const isUrgent = (entry: OutboxEntry): boolean => REMOVALS.has(entry.op.structure.type) || isTrust(entry);

/** False when an upload has to be tried again, which ends the removals. */
async function uploadRemovals(deps: SyncDeps, sealed: readonly Sealed[], onRelay: ReadonlySet<string>): Promise<boolean> {
  return !(await upload(deps, sealed.filter((e) => isUrgent(e) && onRelay.has(e.opId)))).lost;
}

/** The headers of one unit in one request; ordinary ones go one at a time once the relay refuses that. */
async function pushRemovalUnit(deps: SyncDeps, sealed: readonly Sealed[]): Promise<boolean> {
  const together = await pushUnsent(deps, sealed).catch((error: unknown) => {
    if (!isOverQuota(error)) throw error;
    return null;
  });
  if (together !== null) return uploadRemovals(deps, sealed, together);
  const [first] = sealed;
  // A unit of trust ops is never split: its refusal is final.
  if (first !== undefined && isTrust(first)) return false;
  for (const entry of sealed) {
    const onRelay = await pushUnsent(deps, [entry]);
    if (onRelay !== null && !(await uploadRemovals(deps, [entry], onRelay))) return false;
  }
  return true;
}

/**
 * After a quota refusal: sends the removals behind what was refused, so their deletes can free
 * space and a removed device is cut off. Headers go in hlc order and none is passed over, since the
 * relay would refuse a passed-over header as out-of-order for good. The relay keeps no reserve for
 * a Forget or Trim, so this ends at the first thing it refuses.
 */
async function pushRemovals(deps: SyncDeps): Promise<void> {
  const { localDeviceId, store } = deps;
  const all = await store.sync.outbox(localDeviceId, await store.sync.outboxCount(localDeviceId));
  const outbox = all.filter((e) => e.state !== "conflict");
  let rest = outbox.slice(0, outbox.findLastIndex(isUrgent) + 1);
  while (rest.length > 0) {
    const unit = nextUnit(rest, BATCH);
    if (!(await pushRemovalUnit(deps, await sealAll(deps, unit)))) return;
    rest = rest.slice(unit.length);
  }
}

/** A quota refusal is still thrown, once the removals behind it had their turn. */
async function pushBatchOrRemovals(deps: SyncDeps): Promise<Batch> {
  try {
    return await pushBatch(deps);
  } catch (error) {
    if (!isOverQuota(error)) throw error;
    // Whatever the relay refuses next, the quota is what is reported, so the pull still runs.
    await pushRemovals(deps).catch((again: unknown) => {
      if (!(again instanceof TransportError)) throw again;
    });
    throw error;
  }
}

/** The entry of `opId`, or undefined once it is complete. Throws when it was recorded as refused. */
async function waitingEntry(deps: SyncDeps, opId: string): Promise<OutboxEntry | undefined> {
  const { store, localDeviceId } = deps;
  const all = await store.sync.outbox(localDeviceId, Math.max(1, await store.sync.outboxCount(localDeviceId)));
  const entry = all.find((e) => e.opId === opId && e.state !== "conflict");
  if (entry !== undefined) return entry;
  const refused = (await store.sync.rejected(await store.sync.rejectedCount())).some((e) => e.opId === opId);
  if (refused) throw new TransportError("conflict", "the relay refused this op before", undefined, undefined, opId);
  return undefined;
}

/**
 * That one outbox entry of `deps.localDeviceId`, header then bodies, and resolved once the relay has
 * it (accepted or duplicate). Every refusal is thrown and nothing is recorded: the caller decides.
 */
export async function pushOnly(deps: SyncDeps, opId: string): Promise<void> {
  const entry = await waitingEntry(deps, opId);
  if (entry === undefined) return;
  const sealed = await sealAll(deps, [entry]);
  const [one] = sealed;
  if (one?.state === "sealed") {
    await deps.transport.pushHeaders([one.envelope.header]);
    await deps.store.transact((tx) => tx.sync.setPushState([opId], "headers-pushed"));
  }
  if ((await upload(deps, sealed)).lost) throw new TransportError("not-found", "the relay no longer has the header");
}

export async function push(deps: SyncDeps): Promise<PushSummary> {
  // The relay knows nothing of a group until registerGroup has finished.
  if (deps.crypto.group() === null || deps.crypto.pendingBootstrap() !== null) {
    deps.log({ event: "push-skipped", why: "not-registered" });
    return { pushed: 0, conflicts: 0 };
  }
  // A crash between committing a KeyEpoch and taking it up must not seal under the old epoch.
  await absorbKeyEpochs(deps);
  let pushed = 0;
  for (;;) {
    const batch = await pushBatchOrRemovals(deps);
    pushed += batch.pushed;
    if (!batch.more) return { pushed, conflicts: batch.conflicts };
  }
}
