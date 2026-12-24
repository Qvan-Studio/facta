import { trustFieldsFor } from "../core/op/header.ts";
import type { KeyEpochStructure, Op } from "../core/op/types.ts";
import { ClockAheadError, type Clock } from "../core/ports/index.ts";
import { epochDatedAhead, needsRekey } from "../core/trust/epochs.ts";
import { applyOpsInTx } from "./apply-ops.ts";
import { WritesBlockedError } from "./errors.ts";
import { replayKeyEpochs, type KeyEpochDeps, type KeyEpochReplay } from "./key-epochs.ts";
import { clockBeforeUnsent } from "./trust-stamp.ts";
import { buildTrustOp, keyEpochStructure, missingWraps } from "./trust-ops.ts";

/*
 * The automatic re-key and the repair (docs/design.md, "Devices and keys"): when the current epoch can
 * be opened by a key that has no say any more, this device introduces a new one, and it wraps every
 * epoch it holds to whoever should have it and does not. It cannot loop: the new epoch is introduced
 * last, only the trusted devices and the recovery key hold it, and a wrap once made is not missing.
 */

export interface RekeyDeps extends KeyEpochDeps {
  readonly clock: Clock;
  readonly joinPending: () => boolean | Promise<boolean>;
}

/** The current epoch, if some holder of it is neither trusted nor the recovery key; else null. */
function dirtyEpoch(deps: RekeyDeps, { views, trust }: KeyEpochReplay): string | null {
  const current = deps.crypto.currentEpochId();
  return current !== null && needsRekey(current, views, trust) ? current : null;
}

/** The ops stamped ahead of what waits to be sent, or null while this device's clock cannot write. */
async function buildOps(deps: RekeyDeps, structures: readonly KeyEpochStructure[], syncGroupId: string) {
  const { store, localDeviceId: deviceId } = deps;
  const clock = (await clockBeforeUnsent({ store, clock: deps.clock, deviceId })) ?? deps.clock;
  const ops: Op[] = [];
  try {
    for (const structure of structures) ops.push(await buildTrustOp({ store, clock, deviceId, syncGroupId }, structure));
  } catch (error) {
    if (!(error instanceof WritesBlockedError) && !(error instanceof ClockAheadError)) throw error;
    deps.log({ event: "rekey-skipped", why: "clock-ahead" });
    return null;
  }
  return ops;
}

/** This device may emit a KeyEpoch: it is in a registered group, checked, and trusted by its own replay. */
async function replayIfMine(deps: RekeyDeps): Promise<KeyEpochReplay | null> {
  if (deps.crypto.group() === null || deps.crypto.pendingBootstrap() !== null) return null;
  if (await deps.joinPending()) return null;
  const replayed = await replayKeyEpochs(deps);
  return replayed?.trust.trusted.includes(deps.localDeviceId) === true ? replayed : null;
}

/** The epoch ids this call introduced or wrapped again; [] when there was nothing to do. */
export async function rekeyIfNeeded(deps: RekeyDeps): Promise<readonly string[]> {
  const replayed = await replayIfMine(deps);
  if (replayed === null) return [];
  const { crypto, store } = deps;
  const { ops, group } = replayed;
  // Waits for no DeviceAdd still held: anyone can make a header that looks like one, and the repair
  // below wraps to a late device once its add applies.
  const dirty = dirtyEpoch(deps, replayed);
  // A wrap has no quota reserve: behind unsent ops it could hold them back in a full group, and a
  // removal behind it. So the repair waits until they have left.
  const idle = (await store.sync.outboxCount(deps.localDeviceId)) === 0;
  const wraps = idle ? missingWraps(deps, ops, deps.localDeviceId) : [];
  if (dirty === null && wraps.length === 0) return [];
  // Asked before an epoch key is made: skipped every cycle, they would pile up in the key file.
  if (epochDatedAhead(replayed.views, deps.clock.wallMs())) {
    deps.log({ event: "rekey-skipped", why: "clock-ahead" });
    return [];
  }
  const epochId = dirty === null ? null : await crypto.createEpoch();
  const introduced = epochId === null ? [] : [keyEpochStructure(deps, ops, epochId)];
  const structures = [...introduced, ...wraps];
  const built = await buildOps(deps, structures, group.syncGroupId);
  if (built === null) return [];
  await store.transact((tx) => applyOpsInTx(tx, built));
  if (epochId !== null) await crypto.setCurrentEpoch(epochId);
  deps.log({ event: "rekeyed" });
  return structures.map((structure) => structure.epochId);
}
