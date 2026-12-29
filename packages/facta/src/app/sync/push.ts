import { trustFieldsFor } from "../../core/op/header.ts";
import { isMemoryOp, type OpType } from "../../core/op/types.ts";
import { TransportError, type BodyPart, type OutboxEntry, type PushResult } from "../../core/ports/index.ts";
import { absorbKeyEpochs } from "../key-epochs.ts";
import { NEVER_UPLOADED } from "../retention.ts";
import { isTrust, nextUnit } from "./push-cut.ts";
import { settleRefusal, type Settled } from "./push-refused.ts";
import { sealer } from "./seal.ts";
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
  let seal: ((op: OutboxEntry["op"]) => Sealed["envelope"]) | undefined;
  for (const entry of entries) {
    if (entry.state !== "unsealed" && entry.envelope !== null) {
      sealed.push({ ...entry, envelope: entry.envelope });
      continue;
    }
    seal ??= await sealer(deps);
    const envelope = seal(entry.op);
    await deps.store.transact((tx) => {
      tx.sync.saveEnvelope(entry.opId, envelope);
      tx.sync.setPushState([entry.opId], "sealed");
    });
    sealed.push({ ...entry, state: "sealed", envelope });
  }
  return sealed;
}

type Stored = { readonly ids: ReadonlySet<string> } | NonNullable<Settled>;

/** The ids the relay now has, or what was done about its refusal. */
async function pushHeaderBatch(deps: SyncDeps, request: readonly Sealed[]): Promise<Stored> {
  let result: PushResult;
  try {
    result = await deps.transport.pushHeaders(request.map((entry) => entry.envelope.header));
  } catch (error) {
    const settled = await settleRefusal(deps, request, error);
    if (settled === null) throw error;
    return settled;
  }
  return { ids: new Set([...result.accepted, ...result.duplicate]) };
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

/** Pushes the headers not on the relay yet; the ids it has now, or what was done about a refusal. */
async function pushUnsent(deps: SyncDeps, entries: readonly Sealed[]): Promise<Stored> {
  const onRelay = new Set(entries.filter((e) => e.state === "headers-pushed").map((e) => e.opId));
  const unsent = entries.filter((e) => e.state === "sealed");
  if (unsent.length === 0) return { ids: onRelay };
  const stored = await pushHeaderBatch(deps, unsent);
  if (!("ids" in stored)) return stored;
  const ids = unsent.map((entry) => entry.opId).filter((id) => stored.ids.has(id));
  await deps.store.transact((tx) => tx.sync.setPushState(ids, "headers-pushed"));
  return { ids: new Set([...onRelay, ...ids]) };
}

async function pushBatch(deps: SyncDeps): Promise<Batch> {
  const outbox = await deps.store.sync.outbox(deps.localDeviceId, 2 * BATCH);
  const unit = nextUnit(outbox, BATCH);
  const entries = await sealAll(deps, unit);
  const stored = await pushUnsent(deps, entries);
  if (!("ids" in stored)) {
    const dropped = stored.kind === "dropped";
    return { pushed: 0, conflicts: dropped ? stored.rejected : 1, more: dropped };
  }
  const { pushed, lost } = await upload(deps, entries.filter((e) => stored.ids.has(e.opId)));
  const left = unit.length < outbox.length || outbox.length === 2 * BATCH;
  return { pushed, conflicts: 0, more: !lost && pushed > 0 && left };
}

/** What a refused group still sends the bodies of: what frees space, and what revokes. */
const isUrgent = (entry: OutboxEntry): boolean => REMOVALS.has(entry.op.structure.type) || isTrust(entry);

/** False when an upload has to be tried again, which ends the removals. */
async function uploadRemovals(deps: SyncDeps, sealed: readonly Sealed[], onRelay: ReadonlySet<string>): Promise<boolean> {
  try {
    return !(await upload(deps, sealed.filter((e) => isUrgent(e) && onRelay.has(e.opId)))).lost;
  } catch (error) {
    // Their headers are on the relay, so the order holds: what comes behind may still go.
    if (!isOverQuota(error)) throw error;
    return true;
  }
}

/** The headers of one unit in one request; ordinary ones go one at a time once the relay refuses that. */
async function pushRemovalUnit(deps: SyncDeps, sealed: readonly Sealed[]): Promise<boolean> {
  const together = await pushUnsent(deps, sealed).catch((error: unknown) => {
    if (!isOverQuota(error)) throw error;
    return null;
  });
  if (together !== null) return "ids" in together && uploadRemovals(deps, sealed, together.ids);
  const [first] = sealed;
  // A unit of trust ops is never split: its refusal is final.
  if (first !== undefined && isTrust(first)) return false;
  for (const entry of sealed) {
    const stored = await pushUnsent(deps, [entry]);
    if ("ids" in stored && !(await uploadRemovals(deps, [entry], stored.ids))) return false;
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

/** An op in `entries` that the relay lacks comes before the last of `opIds` and is not one of them. */
function passesOver(entries: readonly OutboxEntry[], opIds: ReadonlySet<string>): boolean {
  const before = entries.slice(0, entries.findLastIndex((entry) => opIds.has(entry.opId)));
  return before.some((entry) => !opIds.has(entry.opId) && (entry.state === "unsealed" || entry.state === "sealed"));
}

/**
 * The headers of `opIds`, all waiting in the outbox of `deps.localDeviceId`, in one request, and
 * marked once the relay has them. Every refusal is thrown and nothing is recorded.
 *
 * No waiting op is ever passed over: while an older one is unsent, this throws before anything is
 * sealed or sent. The relay takes a device's headers in rising `hlc` order only, so it would refuse
 * the older one for good, and everything behind it would be stuck.
 */
export async function pushTogether(deps: SyncDeps, opIds: readonly string[]): Promise<void> {
  const { store, localDeviceId } = deps;
  const all = await store.sync.outbox(localDeviceId, Math.max(1, await store.sync.outboxCount(localDeviceId)));
  const wanted = new Set(opIds);
  const entries = all.filter((entry) => wanted.has(entry.opId));
  if (entries.length !== opIds.length) throw new TransportError("not-found", "not all of it is waiting to be sent");
  if (passesOver(all, wanted)) {
    throw new TransportError("out-of-order", "older changes of this device are still waiting to be sent");
  }
  const sealed = await sealAll(deps, entries);
  await deps.transport.pushHeaders(sealed.map((entry) => entry.envelope.header));
  await deps.store.transact((tx) => tx.sync.setPushState(opIds, "headers-pushed"));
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
  let conflicts = 0;
  for (;;) {
    const batch = await pushBatchOrRemovals(deps);
    pushed += batch.pushed;
    conflicts += batch.conflicts;
    if (!batch.more) return { pushed, conflicts };
  }
}
