import type { KeyEpochStructure, Op } from "../core/op/types.ts";
import { TransportError, type Clock } from "../core/ports/index.ts";
import { reduceGroup } from "../core/reduce/reduce-group.ts";
import { newEpochWouldNotCount } from "../core/trust/epochs.ts";
import { epochsToRewrap } from "../core/trust/recovery.ts";
import type { TrustState } from "../core/trust.ts";
import { applyOpsInTx } from "./apply-ops.ts";
import { CURRENT_DEVICE, DATED_AHEAD, DeviceCommandError } from "./device-errors.ts";
import type { SyncService } from "./sync/index.ts";
import { DeviceRefusedError } from "./sync/refused.ts";
import { applySealed, sealWith } from "./sealed-trust-op.ts";
import { clockBeforeUnsent } from "./trust-stamp.ts";
import { buildTrustOp, pendingChanges, keyEpochStructure, withNewEpoch, type EpochOpDeps } from "./trust-ops.ts";

/*
 * Removing devices (docs/design.md, "Devices and keys"): a DeviceRemove per device and a new epoch
 * they are not wrapped to, committed together. It takes ids, asks nothing and prints nothing: the
 * daemon runs it, or the CLI when no daemon does.
 */

export interface DeviceRemoveDeps extends EpochOpDeps {
  /** Null when no relay is configured. */
  readonly sync: Pick<SyncService, "pull" | "push"> | null;
}

export interface Removal {
  readonly removed: readonly string[];
  /** Null when the relay has it. Otherwise why not, in words that may be shown. */
  readonly notSent: string | null;
}

const NO_GROUP = "This device has no sync group on a relay yet.";
const NOT_MEMBER = "This device is not in the sync group any more.";
const NOT_TRUSTED = "That device is not in the group any more.";
const ADDED_AHEAD =
  "The device was added with a clock far ahead, so it cannot be removed yet. Check the clocks and try again.";

/** True when a relay answered the pull. A transport failure leaves the log as it was, and is not fatal. */
async function pulled({ sync }: DeviceRemoveDeps): Promise<boolean> {
  if (sync === null) return false;
  try {
    await sync.pull();
    return true;
  } catch (error) {
    // A removed device removes nobody: that one is not to be swallowed.
    if (!(error instanceof TransportError) || error instanceof DeviceRefusedError) throw error;
    return false;
  }
}

interface Group {
  readonly genesisKey: string;
  readonly ops: readonly Op[];
  readonly trust: TrustState;
}

async function checked(deps: DeviceRemoveDeps, deviceIds: readonly string[]): Promise<Group> {
  const group = deps.crypto.group();
  if (group === null || deps.crypto.pendingBootstrap() !== null) throw new DeviceCommandError(NO_GROUP);
  if (deviceIds.includes(deps.deviceId)) throw new DeviceCommandError(CURRENT_DEVICE);
  const genesisKey = group.recovery.signPublicKey;
  const ops = await deps.store.ops.groupOps();
  const { trust } = reduceGroup(ops, genesisKey);
  if (!trust.trusted.includes(deps.deviceId)) throw new DeviceCommandError(NOT_MEMBER);
  if (deviceIds.some((id) => !trust.trusted.includes(id))) throw new DeviceCommandError(NOT_TRUSTED);
  return { genesisKey, ops, trust };
}

/** The DeviceRemove ops, and the group as it is with them. */
async function removals(deps: DeviceRemoveDeps, clock: Clock, group: Group, deviceIds: readonly string[]) {
  const removes: Op[] = [];
  for (const key of deviceIds) removes.push(await buildTrustOp({ ...deps, clock }, { type: "device-remove/v1", key }));
  const ops = [...group.ops, ...removes];
  const { trust } = reduceGroup(ops, group.genesisKey);
  if (deviceIds.some((id) => trust.trusted.includes(id))) throw new DeviceCommandError(ADDED_AHEAD);
  return { removes, ops, trust };
}

/** Wraps again what the removals would drop, then the new epoch, which has to come last. */
function epochStructures(
  deps: DeviceRemoveDeps,
  group: Group,
  after: { readonly ops: readonly Op[]; readonly trust: TrustState; readonly leaving: ReadonlySet<string> },
  epochId: string,
): readonly KeyEpochStructure[] {
  const held = new Set(deps.crypto.epochIds());
  const dropped = epochsToRewrap(after.ops, group.trust, after.trust).filter((id) => held.has(id));
  return [...dropped, epochId].map((id) => keyEpochStructure(deps, after.ops, id, after.leaving));
}

/** The epoch ops, and the removals sealed: everything the commit needs that the new epoch goes into. */
async function buildEpochs(
  deps: DeviceRemoveDeps,
  group: Group,
  after: Awaited<ReturnType<typeof removals>> & { readonly leaving: ReadonlySet<string> },
  stamping: { readonly clock: Clock; readonly epochId: string },
) {
  const epochs: Op[] = [];
  for (const structure of epochStructures(deps, group, after, stamping.epochId)) {
    epochs.push(await buildTrustOp({ ...deps, clock: stamping.clock }, structure));
  }
  // Sealed now, with the epoch the group already holds: a device that joins meanwhile has no wrap of
  // the new one, and has to learn of the removal.
  const sealed = after.removes.map((op) => ({
    op,
    envelope: sealWith(deps.crypto, deps.syncGroupId, op, (unsigned) => deps.crypto.signHeader(unsigned)),
  }));
  return { epochId: stamping.epochId, epochs, sealed };
}

/** Commits the removals and the new epoch in one transaction; the ids of the ops. */
async function commitRemoval(deps: DeviceRemoveDeps, deviceIds: readonly string[], fresh: boolean): Promise<string[]> {
  const group = await checked(deps, deviceIds);
  // Ahead of the unsent ops only when the log is current: clockBeforeUnsent relies on it.
  const stamp = fresh ? await clockBeforeUnsent(deps) : null;
  const clock = stamp ?? deps.clock;
  if (newEpochWouldNotCount(group.ops, group.genesisKey, deps.deviceId, deps.clock.wallMs(), deviceIds)) {
    throw new DeviceCommandError(DATED_AHEAD);
  }
  const after = await removals(deps, clock, group, deviceIds);
  const { leaving } = await pendingChanges(deps.store, group.ops, group.genesisKey);
  const { epochId, epochs, sealed } = await withNewEpoch(deps, (epochId) =>
    buildEpochs(deps, group, { ...after, leaving }, { clock, epochId }),
  );
  await deps.store.transact((tx) => {
    for (const { op, envelope } of sealed) applySealed(tx, op, envelope);
    applyOpsInTx(tx, epochs);
  });
  await deps.crypto.setCurrentEpoch(epochId);
  return [...after.removes, ...epochs].map((op) => op.opId);
}

/** Why the relay does not have `opIds` after a push, or null when it does. */
async function whyNotSent(
  deps: Pick<DeviceRemoveDeps, "store" | "deviceId" | "sync">,
  opIds: readonly string[],
): Promise<string | null> {
  if (deps.sync === null) return "no relay configured";
  try {
    await deps.sync.push();
  } catch (error) {
    if (!(error instanceof TransportError)) throw error;
    return error.message;
  }
  const { store, deviceId } = deps;
  const waiting = await store.sync.outbox(deviceId, Math.max(1, await store.sync.outboxCount(deviceId)));
  // Asked by id: the same push may have had any number of other ops refused.
  const refused = await store.sync.rejectedAmong(opIds);
  const unsent = new Set([...waiting.map((entry) => entry.opId), ...refused]);
  return opIds.some((id) => unsent.has(id)) ? "the relay has not taken it yet" : null;
}

export async function removeDevices(deps: DeviceRemoveDeps, deviceIds: readonly string[]): Promise<Removal> {
  const fresh = await pulled(deps);
  const opIds = await commitRemoval(deps, deviceIds, fresh);
  return { removed: deviceIds, notSent: await whyNotSent(deps, opIds) };
}
