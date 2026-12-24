import type { Clock, RecoverySession } from "../core/ports/index.ts";
import type { Op, Structure } from "../core/op/types.ts";
import { reduceGroup } from "../core/reduce/reduce-group.ts";
import { epochDatedAhead, keyEpochViews } from "../core/trust/epochs.ts";
import { applyOpsInTx } from "./apply-ops.ts";
import { DATED_AHEAD, DeviceCommandError } from "./device-errors.ts";
import { whyNotSent } from "./device-remove.ts";
import { applySealed, sealWith } from "./sealed-trust-op.ts";
import { createSyncService, type SyncService } from "./sync/index.ts";
import { syncDepsFor, type SyncParts } from "./sync-parts.ts";
import { clockBeforeUnsent } from "./trust-stamp.ts";
import { buildTrustOp, keyEpochStructure, recoveryWraps, type EpochOpDeps } from "./trust-ops.ts";

/*
 * `facta recovery rotate` (docs/design.md, "Devices and keys"): new recovery keys, committed with a
 * proof that they belong to this group and a new epoch. The key the group was created with stays
 * the root of the log. The caller holds the daemon lock and has had the new phrase confirmed.
 */

export interface Rotation {
  /** Null when the relay has it. Otherwise why not, in words that may be shown. */
  readonly notSent: string | null;
}

export const NOTHING_ROTATED = "Nothing was changed. Your old recovery phrase still works.";
const NO_GROUP = "This device has no sync group on a relay yet.";
const NOT_MEMBER = "This device is not in the sync group any more.";

/** Throws unless this device is a trusted member of a group a relay has. */
export async function requireMember({ store, crypto }: Pick<SyncParts, "store" | "crypto">): Promise<void> {
  const group = crypto.group();
  if (group === null || crypto.pendingBootstrap() !== null) throw new DeviceCommandError(NO_GROUP);
  const { trust } = reduceGroup(await store.ops.groupOps(), group.recovery.signPublicKey);
  if (!trust.trusted.includes(crypto.device().deviceId)) throw new DeviceCommandError(NOT_MEMBER);
}

/**
 * Commits, in this order: the rotation, the removal of the genesis key signed by the new one, the
 * new epoch and a wrap of every older one. The first two are sealed now, with the epoch the peers
 * already hold, so they open them at once. The ids of the ops.
 */
async function commitRotation(deps: EpochOpDeps, genesisKey: string, session: RecoverySession): Promise<string[]> {
  const { crypto, store, syncGroupId } = deps;
  const keys = session.publicKeys;
  const ops = await store.ops.groupOps();
  const clock: Clock = (await clockBeforeUnsent(deps)) ?? deps.clock;
  const { trust } = reduceGroup(ops, genesisKey);
  if (epochDatedAhead(keyEpochViews(ops, trust), deps.clock.wallMs())) throw new DeviceCommandError(DATED_AHEAD);
  const epochId = await crypto.createEpoch();
  const build = (structure: Structure): Promise<Op> => buildTrustOp({ ...deps, clock }, structure);

  const rotate = await build({ type: "recovery-rotate/v1", ...keys });
  // Removes no device: it is what shows a restore which key the group started with.
  const removal = { ...(await build({ type: "device-remove/v1", key: genesisKey })), signerKey: keys.signPublicKey };
  const sealed = [
    { op: rotate, envelope: sealWith(crypto, syncGroupId, rotate, (unsigned) => crypto.signHeader(unsigned)) },
    { op: removal, envelope: sealWith(crypto, syncGroupId, removal, (unsigned) => crypto.signHeader(unsigned, session)) },
  ];
  const epoch = await build(keyEpochStructure(deps, [...ops, rotate, removal], epochId));
  const wraps: Op[] = [];
  for (const structure of recoveryWraps(crypto, [...ops, rotate, removal, epoch], keys)) wraps.push(await build(structure));

  await store.transact((tx) => {
    for (const { op, envelope } of sealed) applySealed(tx, op, envelope);
    applyOpsInTx(tx, [epoch, ...wraps]);
  });
  await crypto.setCurrentEpoch(epochId);
  return [rotate, removal, epoch, ...wraps].map((op) => op.opId);
}

async function pullAll(service: SyncService): Promise<void> {
  await service.pull().catch(() => {
    throw new DeviceCommandError(NOTHING_ROTATED);
  });
}

export async function rotateRecovery(parts: SyncParts, session: RecoverySession): Promise<Rotation> {
  await requireMember(parts);
  const group = parts.crypto.group();
  if (group === null) throw new DeviceCommandError(NO_GROUP);
  const how = { deviceId: parts.crypto.device().deviceId, syncGroupId: group.syncGroupId };
  const sync = createSyncService(syncDepsFor(parts, how));
  await pullAll(sync);
  await requireMember(parts); // the pull may have brought this device's removal
  const { store, crypto, clock, log } = parts;
  const deps = { store, crypto, clock, log, ...how };
  const opIds = await commitRotation(deps, group.recovery.signPublicKey, session);
  return { notSent: await whyNotSent({ store, deviceId: how.deviceId, sync }, opIds) };
}
