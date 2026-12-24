import { TransportError, type Clock, type RecoverySession } from "../core/ports/index.ts";
import type { Op, Structure } from "../core/op/types.ts";
import { reduceGroup } from "../core/reduce/reduce-group.ts";
import { newEpochWouldNotCount } from "../core/trust/epochs.ts";
import { applyOpsInTx } from "./apply-ops.ts";
import { DATED_AHEAD, DeviceCommandError, NOT_ROTATED } from "./device-errors.ts";
import { applySealed, sealWith } from "./sealed-trust-op.ts";
import { discardRefused } from "./sync/discard.ts";
import { createSyncService, type SyncService } from "./sync/index.ts";
import { syncDepsFor, type SyncParts } from "./sync-parts.ts";
import { clockBeforeUnsent } from "./trust-stamp.ts";
import { buildTrustOp, pendingChanges, keyEpochStructure, recoveryWraps, withNewEpoch, type EpochOpDeps } from "./trust-ops.ts";

/*
 * `facta recovery rotate` (docs/design.md, "Devices and keys"): new recovery keys, committed with a
 * proof that they belong to this group and a new epoch. The key the group was created with stays
 * the root of the log. The caller holds the daemon lock and has had the new phrase confirmed.
 *
 * In two steps, because the relay takes a RecoveryRotate at its header while the wraps are bodies
 * that follow: every held epoch is wrapped to the new key and is whole on the relay before anything
 * names that key. So a relay that cuts either step off leaves a phrase that restores.
 */

export interface Rotation {
  /** The relay has the RecoveryRotate: the new phrase is the group's and the old one is not. */
  readonly inForce: boolean;
  /** Null when the relay has all of it. Otherwise why not, in words that may be shown. */
  readonly notSent: string | null;
}

const NO_ROOM = "the group's storage on the relay is full (free space or raise its limit first)";
const NO_GROUP = "This device has no sync group on a relay yet.";
const NOT_MEMBER = "This device is not in the sync group any more.";

/** Throws unless this device is a trusted member of a group a relay has. */
export async function requireMember({ store, crypto }: Pick<SyncParts, "store" | "crypto">): Promise<void> {
  const group = crypto.group();
  if (group === null || crypto.pendingBootstrap() !== null) throw new DeviceCommandError(NO_GROUP);
  const { trust } = reduceGroup(await store.ops.groupOps(), group.recovery.signPublicKey);
  if (!trust.trusted.includes(crypto.device().deviceId)) throw new DeviceCommandError(NOT_MEMBER);
}

/** A clock that puts this run's trust ops ahead of the unsent ops, and builds them with it. */
async function builder(deps: EpochOpDeps): Promise<(structure: Structure) => Promise<Op>> {
  const clock: Clock = (await clockBeforeUnsent(deps)) ?? deps.clock;
  return (structure) => buildTrustOp({ ...deps, clock }, structure);
}

/** Step 1: every held epoch wrapped to the new key, and nothing that changes which key counts. */
async function commitWraps(deps: EpochOpDeps, genesisKey: string, session: RecoverySession): Promise<string[]> {
  const ops = await deps.store.ops.groupOps();
  if (newEpochWouldNotCount(ops, genesisKey, deps.deviceId, deps.clock.wallMs())) {
    throw new DeviceCommandError(DATED_AHEAD);
  }
  const build = await builder(deps);
  const wraps: Op[] = [];
  for (const structure of recoveryWraps(deps.crypto, ops, session.publicKeys)) wraps.push(await build(structure));
  await deps.store.transact((tx) => applyOpsInTx(tx, wraps));
  return wraps.map((op) => op.opId);
}

/** Why the relay does not have every part of `opIds`, or null when it does. */
async function shortOf(
  deps: Pick<SyncParts, "store"> & { readonly deviceId: string },
  sync: SyncService,
  opIds: readonly string[],
): Promise<string | null> {
  const { store, deviceId } = deps;
  let reason = "the relay has not taken it yet";
  await sync.push().catch((error: unknown) => {
    if (!(error instanceof TransportError)) throw error;
    reason = error.kind === "over-quota" ? NO_ROOM : error.message;
  });
  const waiting = await store.sync.outbox(deviceId, Math.max(1, await store.sync.outboxCount(deviceId)));
  const refused = await store.sync.rejected(await store.sync.rejectedCount());
  const unsent = new Set([...waiting, ...refused].map((entry) => entry.opId));
  for (const opId of opIds) {
    // A re-wrap the relay had no room for has left the log (`push`).
    if ((await store.ops.header(opId)) === null) return NO_ROOM;
    if (unsent.has(opId)) return reason;
  }
  return null;
}

interface Rotating {
  readonly genesisKey: string;
  readonly session: RecoverySession;
  readonly ops: readonly Op[];
}

/** The ops of step 2 with `epochId` as the new epoch, the first two sealed. */
async function buildRotation(deps: EpochOpDeps, { genesisKey, session, ops }: Rotating, epochId: string) {
  const { crypto, store, syncGroupId } = deps;
  const keys = session.publicKeys;
  const build = await builder(deps);

  const rotate = await build({ type: "recovery-rotate/v1", ...keys });
  // Removes no device: it is what shows a restore which key the group started with.
  const removal = { ...(await build({ type: "device-remove/v1", key: genesisKey })), signerKey: keys.signPublicKey };
  const sealed = [
    { op: rotate, envelope: sealWith(crypto, syncGroupId, rotate, (unsigned) => crypto.signHeader(unsigned)) },
    { op: removal, envelope: sealWith(crypto, syncGroupId, removal, (unsigned) => crypto.signHeader(unsigned, session)) },
  ];
  const { leaving } = await pendingChanges(store, ops, genesisKey);
  const epoch = await build(keyEpochStructure(deps, [...ops, rotate, removal], epochId, leaving));
  return { epochId, sealed, epoch, opIds: [rotate.opId, removal.opId, epoch.opId] };
}

/**
 * Step 2, in this order: the rotation, the removal of the genesis key signed by the new one, and the
 * new epoch. The first two are sealed now, with the epoch the peers already hold, so they open them
 * at once. The ids of the ops.
 */
async function commitRotation(deps: EpochOpDeps, genesisKey: string, session: RecoverySession): Promise<string[]> {
  const { crypto, store } = deps;
  const rotating = { genesisKey, session, ops: await store.ops.groupOps() };
  const { epochId, sealed, epoch, opIds } = await withNewEpoch(deps, (id) => buildRotation(deps, rotating, id));

  await store.transact((tx) => {
    for (const { op, envelope } of sealed) applySealed(tx, op, envelope);
    applyOpsInTx(tx, [epoch]);
  });
  await crypto.setCurrentEpoch(epochId);
  return opIds;
}

/** Takes back a rotation the relay had no room for, before it has any of it. */
async function withdraw(deps: EpochOpDeps, opIds: readonly string[]): Promise<never> {
  await discardRefused({ ...deps, localDeviceId: deps.deviceId }, opIds);
  throw new DeviceCommandError(`${NOT_ROTATED} The relay did not take it: ${NO_ROOM}.`);
}

/** Whether the relay has the header of `opId`, which is what makes it count there. */
async function stored({ store, deviceId }: EpochOpDeps, opId: string): Promise<boolean> {
  const waiting = await store.sync.outbox(deviceId, Math.max(1, await store.sync.outboxCount(deviceId)));
  const entry = waiting.find((each) => each.opId === opId);
  return entry === undefined || entry.state === "headers-pushed";
}

const FULL =
  "The relay has no room for changes this device is still waiting to send. Forget some memories or raise " +
  "the relay's storage limit, run \"facta sync\", then rotate.";

/** A rotation takes room that freeing space needs, so it does not start in a group that is already full. */
async function requireRoom(service: SyncService): Promise<void> {
  await service.push().catch((error: unknown) => {
    if (!(error instanceof TransportError)) throw error;
    if (error.kind === "over-quota") throw new DeviceCommandError(`${NOT_ROTATED} ${FULL}`);
  });
}

const UNREAD = `${NOT_ROTATED} The keys for the new phrase were sent, but the relay could not be read again.`;

async function pullAll(service: SyncService, failed: string): Promise<void> {
  await service.pull().catch(() => {
    throw new DeviceCommandError(failed);
  });
}

export async function rotateRecovery(parts: SyncParts, session: RecoverySession): Promise<Rotation> {
  await requireMember(parts);
  const group = parts.crypto.group();
  if (group === null) throw new DeviceCommandError(NO_GROUP);
  const how = { deviceId: parts.crypto.device().deviceId, syncGroupId: group.syncGroupId };
  const sync = createSyncService(syncDepsFor(parts, how));
  await requireRoom(sync); // before the pull: the answer of its push can be lost
  await pullAll(sync, NOT_ROTATED);
  await requireMember(parts); // the pull may have brought this device's removal
  const { store, crypto, clock, log } = parts;
  const deps = { store, crypto, clock, log, ...how };
  const genesisKey = group.recovery.signPublicKey;

  const wraps = await commitWraps(deps, genesisKey, session);
  const missing = await shortOf(deps, sync, wraps);
  if (missing !== null) {
    throw new DeviceCommandError(`${NOT_ROTATED} The relay did not take the keys for the new phrase: ${missing}.`);
  }

  // That push can have lost an answer too, and step 2 is stamped ahead of what is still unsent. This
  // pull re-keys nothing: the new key holds the current epoch and has no say until step 2.
  await pullAll(createSyncService({ ...syncDepsFor(parts, how), joinPending: () => true }), UNREAD);
  await requireMember(parts);
  const opIds = await commitRotation(deps, genesisKey, session);
  const notSent = await shortOf(deps, sync, opIds);
  if (notSent === null) return { inForce: true, notSent };
  const inForce = await stored(deps, opIds[0] as string);
  if (!inForce && notSent === NO_ROOM) return withdraw(deps, opIds);
  return { inForce, notSent };
}
