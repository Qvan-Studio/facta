import type { OpHeader } from "../../core/op/header.ts";
import { TransportError, type OutboxEntry, type PushResult } from "../../core/ports/index.ts";
import { sealOp } from "./seal.ts";
import type { PushSummary, SyncDeps } from "./types.ts";

/*
 * unsealed -> sealed -> headers-pushed -> complete, persisted after every step, so a crash resumes
 * where it was. Headers before bodies: the relay checks a body against its signed header.
 */

const BATCH = 100; // the outbox page and the headers per request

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

/**
 * Content a Forget or Trim removed since it was sealed, even since the outbox was read, never
 * leaves. The relay is told it is deleted instead, so peers apply the op without it.
 */
async function uploadContent(deps: SyncDeps, opId: string, sealed: Uint8Array | null): Promise<void> {
  if ((await deps.store.ops.header(opId))?.contentDropped) return deps.transport.deleteBodies([opId]);
  if (sealed !== null) await deps.transport.putBody(opId, "content", sealed);
}

/** False when the relay lost the header: it is pushed again next time. */
async function upload(deps: SyncDeps, { opId, envelope }: Sealed): Promise<boolean> {
  const { structureCiphertext, contentCiphertext } = envelope;
  try {
    await deps.transport.putBody(opId, "structure", structureCiphertext);
    await uploadContent(deps, opId, contentCiphertext);
  } catch (error) {
    if (!(error instanceof TransportError)) throw error;
    if (error.kind === "not-found") {
      await deps.store.transact((tx) => tx.sync.setPushState([opId], "sealed"));
      return false;
    }
    if (error.kind !== "gone") throw error;
    // Another device deleted the content already (#34): nothing is left to upload.
    deps.log({ event: "upload-gone", opId });
  }
  await deps.store.transact((tx) => {
    tx.sync.setPushState([opId], "complete");
    tx.sync.dropContentCiphertext(opId);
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

export async function push(deps: SyncDeps): Promise<PushSummary> {
  // The relay knows nothing of a group until registerGroup has finished.
  if (deps.crypto.group() === null || deps.crypto.pendingBootstrap() !== null) {
    deps.log({ event: "push-skipped", why: "not-registered" });
    return { pushed: 0, conflicts: 0 };
  }
  let pushed = 0;
  for (;;) {
    const batch = await pushBatch(deps);
    pushed += batch.pushed;
    if (!batch.more) return { pushed, conflicts: batch.conflicts };
  }
}
