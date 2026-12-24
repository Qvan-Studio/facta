import { compareHlc, decodeHlc, localSeed, type Hlc } from "../core/hlc.ts";
import { trustFieldsFor } from "../core/op/header.ts";
import type { DeviceAddStructure, KeyEpochStructure, Op } from "../core/op/types.ts";
import type { DeviceResetSession } from "../core/ports/crypto.ts";
import type { Envelope } from "../core/ports/index.ts";
import { reduceGroup } from "../core/reduce/reduce-group.ts";
import { deviceDirectory, type DeviceEntry } from "../core/trust/directory.ts";
import { epochDatedAhead, keyEpochViews } from "../core/trust/epochs.ts";
import { epochsToRewrap } from "../core/trust/recovery.ts";
import type { TrustState } from "../core/trust.ts";
import { applyOpsInTx } from "./apply-ops.ts";
import { buildOp } from "./build-op.ts";
import { DATED_AHEAD, DeviceCommandError } from "./device-errors.ts";
import { applySealed, sealWith } from "./sealed-trust-op.ts";
import { stampingFrom } from "./stamp-clock.ts";
import type { SyncParts } from "./sync-parts.ts";
import { buildTrustOp, pendingChanges, keyEpochStructure, withNewEpoch } from "./trust-ops.ts";

/*
 * The trust ops of `facta device reset`: DeviceAdd{new} signed by the old key, DeviceRemove{old} and
 * the epochs, committed together. The DeviceAdd must be the new id's first op on the relay.
 */

type Parts = Pick<SyncParts, "store" | "crypto" | "clock" | "log">;

interface Group {
  readonly syncGroupId: string;
  readonly genesisKey: string;
  readonly ops: readonly Op[];
  readonly trust: TrustState;
}

async function readGroup({ store, crypto }: Parts): Promise<Group> {
  const group = crypto.group();
  if (group === null) throw new DeviceCommandError("This device has no sync group yet.");
  const genesisKey = group.recovery.signPublicKey;
  const ops = await store.ops.groupOps();
  return { syncGroupId: group.syncGroupId, genesisKey, ops, trust: reduceGroup(ops, genesisKey).trust };
}

/** The entry of the old id, whose name and KEM key the new one takes over. */
function entryOf({ ops, trust }: Group, deviceId: string): DeviceEntry {
  const found = deviceDirectory(ops, trust).find((device) => device.deviceId === deviceId);
  if (found === undefined) throw new DeviceCommandError("This device is not in the sync group any more.");
  return found;
}

const addOf = (old: DeviceEntry, session: DeviceResetSession): DeviceAddStructure => ({
  type: "device-add/v1",
  key: session.next.deviceId,
  kemPublicKey: session.next.kemPublicKey,
  name: old.name,
});

/** The old id's latest DeviceAdd: until its date passes, the replay does not take what the old id signs. */
const addedUntil = ({ ops }: Group, deviceId: string): number =>
  Math.max(
    0,
    ...ops.flatMap((op) =>
      op.structure.type === "device-add/v1" && op.structure.key === deviceId ? [decodeHlc(op.hlc).wallMs] : [],
    ),
  );

/** Just after everything that counts for a clock of `deviceId`, which is what `buildTrustOp` does. */
async function nextStamp({ store, clock }: Parts, deviceId: string): Promise<Hlc> {
  const seed = localSeed(await store.ops.frontier(), deviceId, clock.wallMs());
  const wallMs = clock.wallMs();
  return seed.wallMs >= wallMs ? { wallMs: seed.wallMs, counter: seed.counter + 1 } : { wallMs, counter: 0 };
}

function requireEpochsBehind({ clock }: Parts, group: Group, oldDeviceId: string): void {
  if (epochDatedAhead(keyEpochViews(group.ops, group.trust), clock.wallMs(), [oldDeviceId])) {
    throw new DeviceCommandError(DATED_AHEAD);
  }
}

/** Throws unless a DeviceAdd and a DeviceRemove made now would swap the old id for the new one. */
export async function requireSwappable(parts: Parts, session: DeviceResetSession, time: (ms: number) => string): Promise<void> {
  const group = await readGroup(parts);
  const { oldDeviceId, next } = session;
  const clock = stampingFrom(parts.clock, await nextStamp(parts, next.deviceId));
  const as = { clock, device: { deviceId: next.deviceId, syncGroupId: group.syncGroupId } };
  const add = { ...buildOp(as, addOf(entryOf(group, oldDeviceId), session), null), signerKey: oldDeviceId };
  const remove = buildOp(as, { type: "device-remove/v1", key: oldDeviceId }, null);
  const after = reduceGroup([...group.ops, add, remove], group.genesisKey).trust;
  const wanted = [...group.trust.trusted.filter((id) => id !== oldDeviceId), next.deviceId].sort();
  if (after.recoveryKey === group.trust.recoveryKey && after.trusted.join() === wanted.join()) {
    return requireEpochsBehind(parts, group, oldDeviceId);
  }
  throw new DeviceCommandError(
    "This device was added to the group with a clock that was ahead, so it cannot be reset before " +
      `${time(addedUntil(group, oldDeviceId))}. Nothing was changed.`,
  );
}

const STUCK =
  'This device was added to the group with a clock that was ahead, so it cannot be reset. Run "facta recovery restore" ' +
  "to add it again.";

const isTrust = (structure: Op["structure"]): boolean => trustFieldsFor(structure).trustType !== undefined;

/**
 * The normal clock, unless the new id has written already (a daemon can, after a kill): then the
 * trust ops are stamped before all of that.
 */
async function resetClock(parts: Parts, deviceId: string, ops: readonly Op[]) {
  const { store, clock } = parts;
  const own = await store.sync.outbox(deviceId, Math.max(1, await store.sync.outboxCount(deviceId)));
  const [oldest] = own;
  if (oldest === undefined) return clock;
  const from = { wallMs: decodeHlc(oldest.op.hlc).wallMs - 1, counter: 0 };
  const late = ops.some((op) => isTrust(op.structure) && compareHlc(decodeHlc(op.hlc), from) >= 0);
  if (late) throw new DeviceCommandError(STUCK);
  return stampingFrom(clock, from);
}

interface Sealed {
  readonly op: Op;
  readonly envelope: Envelope;
}

interface Built {
  readonly add: Sealed;
  /** Sealed now too, with the epoch the group already holds. */
  readonly remove: Sealed;
  readonly epochs: readonly Op[];
}

/** Wraps again what removing the old id would drop, then the new epoch, which has to come last. */
async function epochStructures(
  parts: Parts,
  group: Group,
  after: readonly Op[],
  epochId: string,
): Promise<readonly KeyEpochStructure[]> {
  const trust = reduceGroup(after, group.genesisKey).trust;
  const held = new Set(parts.crypto.epochIds());
  const dropped = epochsToRewrap(after, group.trust, trust).filter((id) => held.has(id));
  const { leaving } = await pendingChanges(parts.store, group.ops, group.genesisKey);
  return [...dropped, epochId].map((id) => keyEpochStructure(parts, after, id, leaving));
}

async function build(parts: Parts, group: Group, session: DeviceResetSession, epochId: string): Promise<Built> {
  const { crypto, store } = parts;
  const { oldDeviceId, next } = session;
  const clock = await resetClock(parts, next.deviceId, group.ops);
  const deps = { store, clock, deviceId: next.deviceId, syncGroupId: group.syncGroupId };
  const added = await buildTrustOp(deps, addOf(entryOf(group, oldDeviceId), session));
  const add = { ...added, signerKey: oldDeviceId };
  const envelope = sealWith(crypto, group.syncGroupId, add, (unsigned) => session.signHeaderAsOld(unsigned));
  const remove = await buildTrustOp(deps, { type: "device-remove/v1", key: oldDeviceId });
  const epochs: Op[] = [];
  for (const structure of await epochStructures(parts, group, [...group.ops, add, remove], epochId)) {
    epochs.push(await buildTrustOp(deps, structure));
  }
  const removal = sealWith(crypto, group.syncGroupId, remove, (unsigned) => crypto.signHeader(unsigned));
  return { add: { op: add, envelope }, remove: { op: remove, envelope: removal }, epochs };
}

/** The opId of the DeviceAdd that enrolls the new id: the stored one, or built and committed here. */
export async function commitSwap(parts: Parts, session: DeviceResetSession): Promise<string> {
  const group = await readGroup(parts);
  const { oldDeviceId, next } = session;
  const stored = group.ops.find(
    (op) =>
      op.structure.type === "device-add/v1" &&
      op.structure.key === next.deviceId &&
      op.deviceId === next.deviceId &&
      op.signerKey === oldDeviceId,
  );
  if (stored !== undefined) return stored.opId;
  requireEpochsBehind(parts, group, oldDeviceId);
  const built = await withNewEpoch(parts, async (epochId) => ({
    epochId,
    ...(await build(parts, group, session, epochId)),
  }));
  const { epochId, add, remove, epochs } = built;
  await parts.store.transact((tx) => {
    for (const { op, envelope } of [add, remove]) applySealed(tx, op, envelope);
    applyOpsInTx(tx, epochs);
  });
  await parts.crypto.setCurrentEpoch(epochId);
  return add.op.opId;
}
