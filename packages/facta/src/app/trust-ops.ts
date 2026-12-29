import { isAheadOfLocal, localSeed, type Hlc } from "../core/hlc.ts";
import { structureSchema } from "../core/op/schemas.ts";
import type { DeviceAddStructure, KeyEpochStructure, Op, Structure } from "../core/op/types.ts";
import { ClockAheadError, CryptoError, type Clock, type Crypto, type RecoveryPublicKeys, type Store } from "../core/ports/index.ts";
import { reduceGroup } from "../core/reduce/reduce-group.ts";
import { deviceDirectory, type DeviceEntry } from "../core/trust/directory.ts";
import { currentRecovery, epochsWithoutWrap, orphanedEpochs, recipientsByEpoch } from "../core/trust/recovery.ts";
import type { TrustState } from "../core/trust.ts";
import { applyOpsInTx } from "./apply-ops.ts";
import { buildOp } from "./build-op.ts";
import { DeviceCommandError } from "./device-errors.ts";
import { WritesBlockedError } from "./errors.ts";
import type { KeyEpochEvent } from "./key-epochs.ts";
import { heldChanges, type HeldChanges } from "./sync/trust.ts";

/* A device-trust op of this device, for pairing (#36) and device management (#37). */

export interface TrustOpDeps {
  readonly store: Store;
  readonly clock: Clock;
  readonly deviceId: string;
  readonly syncGroupId: string;
}

/** A key epoch wraps to at most 64 keys, and one is the recovery key's. */
export const MAX_EPOCH_DEVICES = 63;

export interface EpochOpDeps extends TrustOpDeps {
  readonly crypto: Crypto;
  readonly log: (event: KeyEpochEvent) => void;
}

/** `heldChanges` over what this device holds back now. */
export async function pendingChanges(store: Store, ops: readonly Op[], genesisKey: string): Promise<HeldChanges> {
  return heldChanges((await store.sync.pending()).map((entry) => entry.header), ops, genesisKey);
}

/** The latest stamp a trust op of this device has to follow. Throws while `clock` is too far behind it to write. */
export async function writableSeed({ store, clock, deviceId }: Omit<TrustOpDeps, "syncGroupId">): Promise<Hlc> {
  const latest = localSeed(await store.ops.frontier(), deviceId, clock.wallMs());
  if (isAheadOfLocal(latest, clock.wallMs())) {
    throw new WritesBlockedError(new ClockAheadError(latest.wallMs - clock.wallMs()));
  }
  return latest;
}

/**
 * Stamped after every op in the store, also ones another process (the daemon) wrote since this
 * clock was seeded: the relay takes a device's headers in rising hlc order only.
 */
export async function buildTrustOp(deps: TrustOpDeps, structure: Structure): Promise<Op> {
  const { store, clock, deviceId, syncGroupId } = deps;
  clock.observe(await writableSeed(deps));
  return buildOp({ clock, device: { deviceId, syncGroupId } }, structure, null);
}

/**
 * Builds the DeviceAdd and commits it here, and returns its id. Run by whoever owns this
 * device's clock: the daemon when one runs, so its next op is stamped after this one.
 */
export async function commitDeviceAdd(deps: TrustOpDeps, structure: DeviceAddStructure): Promise<string> {
  // Checked before it becomes an op: a name or key that cannot be synced would stay in the log.
  structureSchema.parse(structure);
  const op = await buildTrustOp(deps, structure);
  await deps.store.transact((tx) => applyOpsInTx(tx, [op]));
  return op.opId;
}

/**
 * A new epoch for what `build` makes with it. Its key is saved before the ops are committed, so that a
 * crash leaves no committed epoch this device cannot open. When `build` throws or gives null, no op will
 * name the epoch and the key is taken out again. `build` ends before the store transaction: a
 * transaction that throws may have committed, so the key stays then.
 */
export async function withNewEpoch<T>(
  { crypto, log }: Pick<EpochOpDeps, "crypto" | "log">,
  build: (epochId: string) => Promise<T>,
): Promise<T> {
  const epochId = await crypto.createEpoch();
  let used = false;
  try {
    const built = await build(epochId);
    used = built !== null;
    return built;
  } finally {
    // A key that cannot be taken out is logged and left: what stopped `build` matters more.
    if (!used) await crypto.discardEpoch(epochId).catch(() => log({ event: "epoch-key-kept" }));
  }
}

interface Replay {
  readonly trust: TrustState;
  readonly given: RecoveryPublicKeys;
}

function replay(crypto: Crypto, ops: readonly Op[]): Replay {
  const group = crypto.group();
  if (group === null) throw new CryptoError("no-group", "this device has no sync group yet");
  return { trust: reduceGroup(ops, group.recovery.signPublicKey).trust, given: group.recovery };
}

/** Null for a device whose KEM key no one can wrap to: one bad entry must not block a revocation. */
function wrapFor(deps: Pick<EpochOpDeps, "crypto" | "log">, epochId: string, device: DeviceEntry) {
  try {
    return { recipient: device.deviceId, wrapped: deps.crypto.wrapKey(epochId, device.kemPublicKey) };
  } catch (error) {
    if (!(error instanceof CryptoError) || error.code !== "malformed") throw error;
    deps.log({ event: "bad-device-key", deviceId: device.deviceId });
    return null;
  }
}

const NONE: ReadonlySet<string> = new Set();

/** Recipients: every trusted device of `ops`, plus the current recovery key, but none of `leaving`. */
export function keyEpochStructure(
  deps: Pick<EpochOpDeps, "crypto" | "log">,
  ops: readonly Op[],
  epochId: string,
  leaving: ReadonlySet<string> = NONE,
): KeyEpochStructure {
  const { trust, given } = replay(deps.crypto, ops);
  const devices = deviceDirectory(ops, trust).filter((device) => device.status === "trusted");
  if (devices.length > MAX_EPOCH_DEVICES) {
    throw new DeviceCommandError("This group has more devices than one key epoch can hold (63).");
  }
  const recovery = currentRecovery(ops, trust, given);
  const wrappedKeys = devices
    .filter((device) => !leaving.has(device.deviceId))
    .flatMap((device) => wrapFor(deps, epochId, device) ?? []);
  if (!leaving.has(recovery.signPublicKey)) {
    wrappedKeys.push({ recipient: recovery.signPublicKey, wrapped: deps.crypto.wrapKey(epochId, recovery.kemPublicKey) });
  }
  return { type: "key-epoch/v1", epochId, wrappedKeys };
}

/** One KeyEpoch per accepted epoch this device holds that has no wrap to `recovery`: wrapped to that key alone. */
export function recoveryWraps(crypto: Crypto, ops: readonly Op[], recovery: RecoveryPublicKeys): readonly KeyEpochStructure[] {
  const { trust } = replay(crypto, ops);
  const held = new Set(crypto.epochIds());
  return epochsWithoutWrap(ops, trust, recovery.signPublicKey)
    .filter((epochId) => held.has(epochId))
    .map((epochId) => {
      const wrapped = crypto.wrapKey(epochId, recovery.kemPublicKey);
      return { type: "key-epoch/v1", epochId, wrappedKeys: [{ recipient: recovery.signPublicKey, wrapped }] };
    });
}

export interface MissingWraps {
  /** Epochs no accepted KeyEpoch names. A removed device holds them, so a new epoch has to follow. */
  readonly orphaned: readonly KeyEpochStructure[];
  readonly others: readonly KeyEpochStructure[];
}

/**
 * One KeyEpoch per epoch this device holds that another trusted device or the current recovery key
 * has no wrap of. Only a wrap counts: a DeviceAdd does not show what its signer handed over, and an
 * epoch made while a device was joining, restoring or resetting was never wrapped to it. An orphaned
 * epoch has no accepted wrap that will last, so this device gets one of it too. None of
 * `held.leaving` gets one.
 */
export function missingWraps(
  deps: Pick<EpochOpDeps, "crypto" | "log">,
  ops: readonly Op[],
  self: string,
  held: Pick<HeldChanges, "leaving" | "ignored"> = { leaving: NONE, ignored: NONE },
): MissingWraps {
  const { leaving } = held;
  const { trust, given } = replay(deps.crypto, ops);
  const devices = deviceDirectory(ops, trust).filter((d) => d.status === "trusted" && !leaving.has(d.deviceId));
  const recovery = currentRecovery(ops, trust, given);
  const keys = new Set(deps.crypto.epochIds());
  const wrapsOf = (epochId: string, to: ReadonlySet<string>, targets: readonly DeviceEntry[]) => {
    if (!keys.has(epochId)) return [];
    const lacking = targets.filter((device) => !to.has(device.deviceId));
    const forRecovery = !to.has(recovery.signPublicKey) && !leaving.has(recovery.signPublicKey);
    // More than one KeyEpoch holds, the recovery key's included: a store would refuse to read the op.
    if (lacking.length + Number(forRecovery) > MAX_EPOCH_DEVICES + 1) {
      deps.log({ event: "rekey-skipped", why: "too-many-devices" });
      return [];
    }
    const wrappedKeys = lacking.flatMap((device) => wrapFor(deps, epochId, device) ?? []);
    if (forRecovery) {
      const wrapped = deps.crypto.wrapKey(epochId, recovery.kemPublicKey);
      wrappedKeys.push({ recipient: recovery.signPublicKey, wrapped });
    }
    return wrappedKeys.length === 0 ? [] : [{ type: "key-epoch/v1" as const, epochId, wrappedKeys }];
  };
  const others = devices.filter((device) => device.deviceId !== self);
  const orphans = new Set(orphanedEpochs(ops, trust, held.ignored));
  return {
    orphaned: [...orphans].flatMap((epochId) => wrapsOf(epochId, NONE, devices)),
    // One wrap per epoch: an orphan's already goes to everyone.
    others: [...recipientsByEpoch(ops, trust)].flatMap(([epochId, to]) =>
      orphans.has(epochId) ? [] : wrapsOf(epochId, to, others),
    ),
  };
}
