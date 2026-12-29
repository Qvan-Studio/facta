import { TransportError, type OutboxEntry } from "../../core/ports/index.ts";
import { reduceGroup } from "../../core/reduce/reduce-group.ts";
import { currentRecovery } from "../../core/trust/recovery.ts";
import { replayKeyEpochs } from "../key-epochs.ts";
import { discardRefused } from "./discard.ts";
import { isTrust } from "./push-cut.ts";
import type { SyncDeps } from "./types.ts";

/*
 * Headers the relay refuses (docs/design.md, "The sync client"): which of them this device gives up
 * on, so that the ops behind them can still leave.
 */

/**
 * "conflict": recorded, and the batch ends. "dropped": the op left the log, the rest may be sent now,
 * `rejected` of them recorded. Null: the failure is the caller's to throw.
 */
export type Settled = { readonly kind: "conflict" } | { readonly kind: "dropped"; readonly rejected: number } | null;

/** A header the relay has another version of is a bug: recorded, never retried. */
async function recordConflict(deps: SyncDeps, opId: string): Promise<void> {
  const at = deps.clock.wallMs();
  await deps.store.transact((tx) => {
    tx.sync.setPushState([opId], "conflict");
    tx.sync.recordRejected({ opId, deviceId: deps.localDeviceId, why: "conflict", at });
  });
  deps.log({ event: "push-conflict", opId });
}

/** This device's own replay does not take the op either, so the relay's refusal is not news to argue with. */
async function ignoredHere({ store, crypto }: SyncDeps, opId: string): Promise<boolean> {
  const group = crypto.group();
  if (group === null) return false;
  return reduceGroup(await store.ops.groupOps(), group.recovery.signPublicKey).trust.ignored.includes(opId);
}

/**
 * The removal of the genesis key under the current recovery key, which a rotation makes: a later
 * restore needs it to find where the log starts. A rotation the relay refused does not count here,
 * or its removal, which the relay can never take, would hold back everything behind it.
 */
async function provesLogStart({ store, crypto }: SyncDeps, { op, envelope }: OutboxEntry): Promise<boolean> {
  const group = crypto.group();
  if (group === null || op.structure.type !== "device-remove/v1") return false;
  if (op.structure.key !== group.recovery.signPublicKey) return false;
  const ops = await store.ops.groupOps();
  const refused = new Set(await store.sync.rejectedAmong(ops.map((each) => each.opId)));
  const { trust } = reduceGroup(ops, group.recovery.signPublicKey);
  const counted = ops.filter((each) => !refused.has(each.opId));
  return envelope?.header.signerKey === currentRecovery(counted, trust, group.recovery).signPublicKey;
}

/**
 * A refusal that will be given again for ever: of an op another key signed (a lost rotation, a dead
 * reset), or of a trust op this device signed that its own replay ignores too. The second condition
 * keeps a relay from making a removal disappear by refusing it. The op leaves the log with it: the
 * relay will never have it, so no other device will. Never the op of `provesLogStart`: its refusal
 * stays, and `facta status` shows it.
 */
async function forbiddenForGood(deps: SyncDeps, refused: OutboxEntry): Promise<boolean> {
  if (await provesLogStart(deps, refused)) return false;
  const signer = refused.envelope?.header.signerKey;
  if (signer !== undefined && signer !== deps.localDeviceId) return true;
  return isTrust(refused) && (await ignoredHere(deps, refused.opId));
}

async function drop(deps: SyncDeps, opId: string): Promise<void> {
  await discardRefused(deps, [opId]);
  const at = deps.clock.wallMs();
  await deps.store.transact((tx) => tx.sync.recordRejected({ opId, deviceId: deps.localDeviceId, why: "conflict", at }));
  deps.log({ event: "push-conflict", opId });
}

/**
 * The KeyEpochs ahead of any DeviceRemove that a full group may do without, since the relay keeps no
 * room for them and `rekeyIfNeeded` makes them again: wraps of epochs that an op outside this request
 * introduced, and, while a DeviceRemove waits behind them, an automatic re-key's own new epoch too.
 * The wrap of an orphaned epoch introduces it (no op the replay accepts does), so it stays with the
 * new epoch behind it: given up alone, every cycle would repair it and make another epoch.
 * Not in a request with a RecoveryRotate: its epoch is part of the rotation.
 */
async function dispensable(deps: SyncDeps, request: readonly OutboxEntry[]): Promise<readonly string[]> {
  const { store, localDeviceId } = deps;
  const sending = new Set(request.map((entry) => entry.opId));
  const views = (await replayKeyEpochs(deps))?.views ?? [];
  const known = new Set(views.filter((view) => !sending.has(view.opId)).map((view) => view.epochId));
  const waiting = await store.sync.outbox(localDeviceId, Math.max(1, await store.sync.outboxCount(localDeviceId)));
  const rotating = request.some((entry) => entry.op.structure.type === "recovery-rotate/v1");
  const removing = !rotating && waiting.some((entry) => entry.op.structure.type === "device-remove/v1");
  const firstRemove = request.findIndex((entry) => entry.op.structure.type === "device-remove/v1");
  return request.slice(0, firstRemove === -1 ? request.length : firstRemove).flatMap(({ opId, op }) =>
    op.structure.type === "key-epoch/v1" && (removing || known.has(op.structure.epochId)) ? [opId] : [],
  );
}

/** `request`: the sealed entries whose headers were in the refused request. */
export async function settleRefusal(deps: SyncDeps, request: readonly OutboxEntry[], error: unknown): Promise<Settled> {
  if (!(error instanceof TransportError)) return null;
  if (error.kind === "over-quota") {
    const spare = await dispensable(deps, request);
    if (spare.length === 0) return null;
    await discardRefused(deps, spare);
    deps.log({ event: "rekey-skipped", why: "over-quota" });
    return { kind: "dropped", rejected: 0 };
  }
  const refused = request.find((entry) => entry.opId === error.opId);
  if (refused === undefined) return null;
  if (error.kind === "conflict") {
    await recordConflict(deps, refused.opId);
    return { kind: "conflict" };
  }
  if (error.kind !== "forbidden" || !(await forbiddenForGood(deps, refused))) return null;
  await drop(deps, refused.opId);
  return { kind: "dropped", rejected: 1 };
}
