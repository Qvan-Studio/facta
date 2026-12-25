import type { RecoverySession, RequestSigner } from "../core/ports/index.ts";
import { reduceGroup } from "../core/reduce/reduce-group.ts";
import { deviceDirectory, type DeviceEntry } from "../core/trust/directory.ts";
import { DeviceCommandError } from "./device-errors.ts";
import { removeDevices } from "./device-remove.ts";
import { ALREADY_IN_GROUP, discardOwnGroup, requireUnregistered } from "./own-group.ts";
import { addStamp, enrollSelf, unwrapEpochs, type Recovering } from "./recovery-enroll.ts";
import { proveGroup } from "./recovery-lookup.ts";
import { createSyncService, type SyncService } from "./sync/index.ts";
import { relayChange, saveRegisteredOrigin } from "./sync/relay-origin.ts";
import { syncDepsFor, type SyncParts } from "./sync-parts.ts";

/*
 * `facta recovery restore` (docs/design.md, "Devices and keys"): from the recovery phrase alone back
 * into the group. The caller holds the daemon lock. Every step can be cut off and run again.
 */

export interface RestoreUi {
  confirmDiscard(): Promise<boolean>;
  /** The other trusted devices; true to remove them, null when the question was not answered. */
  confirmRemoval(devices: readonly DeviceEntry[]): Promise<boolean | null>;
  write(line: string): void;
}

export interface RestoreDeps extends SyncParts {
  /** Saves the relay URL in config.json. */
  saveRelay(url: string): Promise<void>;
}

export interface RestoreInput {
  readonly session: RecoverySession;
  readonly group: string | null;
  readonly deviceName: string;
}

export interface RestoreResult {
  readonly deviceId: string;
  readonly unopenedKeys: number;
}

const NO_GROUP = "No sync group on this relay uses this recovery phrase.";
const NOT_AMONG = "That group is not among those this recovery phrase opens on this relay.";
const ALREADY_HERE = 'This device is already in the group. "facta device list" shows its devices.';
const NOTHING_OPENS = "No key of this group could be opened with this recovery phrase. Nothing was changed.";
const NOT_REMOVED = 'Nothing was removed. "facta device remove" removes a device.';

/** The recovery key as the signer of relay requests. */
export const requestSigner = (session: RecoverySession): RequestSigner => ({
  publicKey: session.publicKeys.signPublicKey,
  sign: (message) => session.sign(message),
});

/** Step 1: the group meant, among those the relay names for this key. */
async function findGroup(deps: RestoreDeps, { session, group }: RestoreInput): Promise<string> {
  const found = await deps.connect(deps.crypto.group()?.syncGroupId ?? "").lookupGroups(requestSigner(session));
  const [first] = found;
  if (first === undefined) throw new DeviceCommandError(NO_GROUP);
  if (group !== null) {
    if (!found.includes(group)) throw new DeviceCommandError(NOT_AMONG);
    return group;
  }
  if (found.length === 1) return first;
  throw new DeviceCommandError(
    `Several sync groups on this relay use this recovery phrase:\n${found.join("\n")}\nRun it again with --group <id>.`,
  );
}

/**
 * "discard": an own group no relay knows goes first. "held": this device has the group already.
 * "enrolled": the relay trusts it already, but its own log has not caught up.
 */
type Standing = "none" | "discard" | "held" | "enrolled";

/** Step 3: what this device is now, and whether it may go on. */
async function standingOf(run: Recovering, deps: RestoreDeps, ui: RestoreUi): Promise<Standing> {
  const { crypto, store } = deps;
  const held = crypto.group();
  if (held === null) return "none";
  if (crypto.pendingBootstrap() !== null) {
    await requireUnregistered(deps);
    if (!(await ui.confirmDiscard())) throw new DeviceCommandError("Nothing was changed.");
    return "discard";
  }
  if (held.syncGroupId !== run.proven.syncGroupId) throw new DeviceCommandError(ALREADY_IN_GROUP);
  const reset = crypto.pendingDeviceReset();
  reset?.discard();
  const author = run.session.publicKeys.signPublicKey;
  const { deviceId } = crypto.device();
  const done = run.proven.trust.trusted.includes(deviceId) && reset === null;
  if (!done || (await store.sync.outboxCount(author)) > 0) return "held";
  const { trust } = reduceGroup(await store.ops.groupOps(), held.recovery.signPublicKey);
  if (trust.trusted.includes(deviceId)) throw new DeviceCommandError(ALREADY_HERE);
  return "enrolled";
}

/** Steps 4 to 6: the epoch keys, the group and the relay. The URL is saved last. */
async function takeUpGroup(run: Recovering, deps: RestoreDeps, standing: Standing): Promise<number> {
  const { crypto, store, relayUrl } = deps;
  const changed = await relayChange(store, relayUrl);
  if (changed !== null && standing !== "discard") throw new DeviceCommandError(changed.message);
  let opened = await unwrapEpochs(run);
  if (opened.current === null) throw new DeviceCommandError(NOTHING_OPENS);
  if (standing === "discard") {
    await discardOwnGroup(deps);
    opened = await unwrapEpochs(run); // discarding drops every epoch key
  }
  const current = opened.current as string;
  if (standing === "held" || standing === "enrolled") await crypto.setCurrentEpoch(current);
  else {
    const { kemPublicKey } = run.session.publicKeys;
    const recovery = { signPublicKey: run.proven.genesisKey, kemPublicKey };
    await crypto.adoptGroup({ syncGroupId: run.proven.syncGroupId, recovery }, current);
  }
  await saveRegisteredOrigin(store, relayUrl);
  // Last: saved earlier, a daemon could register this device's own group there.
  await deps.saveRelay(relayUrl);
  return opened.unopened;
}

/** Step 11: the other devices may be lost or stolen. */
async function offerRemoval(deps: RestoreDeps, ui: RestoreUi, service: SyncService): Promise<void> {
  const { crypto, store, clock, log } = deps;
  const group = crypto.group();
  if (group === null) return;
  const ops = await store.ops.groupOps();
  const { deviceId } = crypto.device();
  const { trust } = reduceGroup(ops, group.recovery.signPublicKey);
  const others = deviceDirectory(ops, trust).filter((d) => d.status === "trusted" && d.deviceId !== deviceId);
  if (others.length === 0) return;
  const answer = await ui.confirmRemoval(others);
  if (answer === null) return ui.write(NOT_REMOVED);
  if (!answer) return;
  const removal = { store, crypto, clock, deviceId, syncGroupId: group.syncGroupId, log, sync: service };
  await removeDevices(removal, others.map((other) => other.deviceId));
}

/** Steps 10 to 12, as this device. */
async function catchUp(deps: RestoreDeps, ui: RestoreUi, syncGroupId: string): Promise<void> {
  const how = { deviceId: deps.crypto.device().deviceId, syncGroupId };
  const service = createSyncService(syncDepsFor(deps, how));
  try {
    await service.pull();
    await offerRemoval(deps, ui, service);
    await service.syncOnce();
  } catch (error) {
    const reason = error instanceof Error ? error.message : "unknown error";
    throw new DeviceCommandError(`This device is in the group, but the sync did not finish: ${reason}. Run "facta sync".`);
  }
}

export async function restoreGroup(deps: RestoreDeps, ui: RestoreUi, input: RestoreInput): Promise<RestoreResult> {
  const { session } = input;
  const syncGroupId = await findGroup(deps, input);
  const transport = deps.connect(syncGroupId).as(requestSigner(session));
  const proven = await proveGroup(transport, deps.crypto, syncGroupId, session.publicKeys.signPublicKey);
  const run: Recovering = { parts: deps, session, proven, transport };
  const standing = await standingOf(run, deps, ui);
  const stamp = addStamp(run); // before anything is changed: it refuses a group dated ahead
  const unopened = await takeUpGroup(run, deps, standing);
  if (standing !== "enrolled") await enrollSelf(run, stamp, input.deviceName);
  await deps.crypto.pendingDeviceReset()?.finish();
  await catchUp(deps, ui, syncGroupId);
  return { deviceId: deps.crypto.device().deviceId, unopenedKeys: unopened };
}
