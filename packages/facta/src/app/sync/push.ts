import { trustFieldsFor, type OpHeader } from "../../core/op/header.ts";
import { isMemoryOp, type OpType } from "../../core/op/types.ts";
import { TransportError, type OutboxEntry, type PushResult } from "../../core/ports/index.ts";
import { NEVER_UPLOADED } from "../retention.ts";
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

/** A header the relay has another version of is a bug: recorded, never retried. */
async function recordConflict(deps: SyncDeps, opId: string): Promise<void> {
  const at = deps.clock.wallMs();
  await deps.store.transact((tx) => {
    tx.sync.setPushState([opId], "conflict");
    tx.sync.recordRejected({ opId, deviceId: deps.localDeviceId, why: "conflict", at });
  });
  deps.log({ event: "push-conflict", opId });
}

/** The ids the relay now has, or null after a conflict. */
async function pushHeaderBatch(deps: SyncDeps, headers: readonly OpHeader[]): Promise<ReadonlySet<string> | null> {
  let result: PushResult;
  try {
    result = await deps.transport.pushHeaders(headers);
  } catch (error) {
    if (!(error instanceof TransportError) || error.kind !== "conflict") throw error;
    const refused = headers.find((h) => h.opId === error.opId);
    if (refused === undefined) throw error;
    await recordConflict(deps, refused.opId);
    return null;
  }
  return new Set([...result.accepted, ...result.duplicate]);
}

/** A trust op needs no content: a full group, which refuses it, has no say over the op. */
async function putContent(deps: SyncDeps, opId: string, op: Sealed["op"], bytes: Uint8Array): Promise<void> {
  try {
    await deps.transport.putBody(opId, "content", bytes);
  } catch (error) {
    if (!isOverQuota(error) || trustFieldsFor(op.structure).trustType === undefined) throw error;
  }
}

/** False when the relay lost the header: it is pushed again next time. */
async function upload(deps: SyncDeps, { opId, op, envelope }: Sealed): Promise<boolean> {
  const { structureCiphertext, contentCiphertext } = envelope;
  let withheld = false;
  try {
    await deps.transport.putBody(opId, "structure", structureCiphertext);
    // Content dropped since it was sealed, even since the outbox was read, never leaves: the
    // queued relay delete makes readers get `gone` for it.
    withheld = contentCiphertext === null || ((await deps.store.ops.header(opId))?.contentDropped ?? false);
    if (!withheld && contentCiphertext !== null) await putContent(deps, opId, op, contentCiphertext);
  } catch (error) {
    if (!(error instanceof TransportError)) throw error;
    if (error.kind === "not-found") {
      await deps.store.transact((tx) => tx.sync.setPushState([opId], "sealed"));
      return false;
    }
    if (error.kind !== "gone") throw error;
    // Another device deleted the content already: nothing is left to upload.
    deps.log({ event: "upload-gone", opId });
  }
  await deps.store.transact((tx) => {
    tx.sync.setPushState([opId], "complete");
    tx.sync.dropContentCiphertext(opId);
    // Its delete is then sent whatever a revival says: there is no copy on the relay to keep.
    if (withheld && isMemoryOp(op)) tx.sync.setValue(NEVER_UPLOADED + opId, "1");
  });
  return true;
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
  const outbox = await deps.store.sync.outbox(deps.localDeviceId, BATCH);
  const entries = await sealAll(deps, outbox);
  const onRelay = await pushUnsent(deps, entries);
  if (onRelay === null) return { pushed: 0, conflicts: 1, more: false };
  let pushed = 0;
  for (const entry of entries.filter((e) => onRelay.has(e.opId))) {
    if (!(await upload(deps, entry))) return { pushed, conflicts: 0, more: false };
    pushed += 1;
  }
  return { pushed, conflicts: 0, more: pushed > 0 && outbox.length === BATCH };
}

/** False when an upload has to be tried again, which ends the removals. */
async function uploadRemovals(deps: SyncDeps, sealed: readonly Sealed[], onRelay: ReadonlySet<string>): Promise<boolean> {
  for (const removal of sealed.filter((e) => REMOVALS.has(e.op.structure.type) && onRelay.has(e.opId))) {
    if (!(await upload(deps, removal))) return false;
  }
  return true;
}

/** The headers of one batch in one request; one at a time once the relay refuses that. */
async function pushRemovalBatch(deps: SyncDeps, sealed: readonly Sealed[]): Promise<boolean> {
  const together = await pushUnsent(deps, sealed).catch((error: unknown) => {
    if (!isOverQuota(error)) throw error;
    return null;
  });
  if (together !== null) return uploadRemovals(deps, sealed, together);
  for (const entry of sealed) {
    const onRelay = await pushUnsent(deps, [entry]);
    if (onRelay !== null && !(await uploadRemovals(deps, [entry], onRelay))) return false;
  }
  return true;
}

/**
 * After a quota refusal: sends the removals behind what was refused, so their deletes can free
 * space. Headers go in hlc order and none is passed over, since the relay would refuse a
 * passed-over header as out-of-order for good. The relay keeps no reserve for a removal, so this
 * ends at the first thing it refuses.
 */
async function pushRemovals(deps: SyncDeps): Promise<void> {
  const { localDeviceId, store } = deps;
  const all = await store.sync.outbox(localDeviceId, await store.sync.outboxCount(localDeviceId));
  const outbox = all.filter((e) => e.state !== "conflict");
  const upTo = outbox.slice(0, outbox.findLastIndex((e) => REMOVALS.has(e.op.structure.type)) + 1);
  for (let at = 0; at < upTo.length; at += BATCH) {
    if (!(await pushRemovalBatch(deps, await sealAll(deps, upTo.slice(at, at + BATCH))))) return;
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

export async function push(deps: SyncDeps): Promise<PushSummary> {
  // The relay knows nothing of a group until registerGroup has finished.
  if (deps.crypto.group() === null || deps.crypto.pendingBootstrap() !== null) {
    deps.log({ event: "push-skipped", why: "not-registered" });
    return { pushed: 0, conflicts: 0 };
  }
  let pushed = 0;
  for (;;) {
    const batch = await pushBatchOrRemovals(deps);
    pushed += batch.pushed;
    if (!batch.more) return { pushed, conflicts: batch.conflicts };
  }
}
