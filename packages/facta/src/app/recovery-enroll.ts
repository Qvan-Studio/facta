import { compareHlc, decodeHlc, isAheadOfLocal, type Hlc } from "../core/hlc.ts";
import type { Op } from "../core/op/types.ts";
import { CryptoError, type RecoverySession, type Transport } from "../core/ports/index.ts";
import { currentEpoch, keyEpochViews } from "../core/trust/epochs.ts";
import { buildOp } from "./build-op.ts";
import { DeviceCommandError } from "./device-errors.ts";
import type { ProvenGroup } from "./recovery-lookup.ts";
import { applySealed, sealWith } from "./sealed-trust-op.ts";
import { stampingFrom } from "./stamp-clock.ts";
import { fetchAndOpen } from "./sync/fetch-and-open.ts";
import { pushOnly } from "./sync/push.ts";
import { syncDepsFor, type SyncParts } from "./sync-parts.ts";

/*
 * What `facta recovery restore` does with the recovery key itself: opens the group's epoch keys and
 * enrolls this device with a DeviceAdd that the key writes and signs.
 */

export interface Recovering {
  readonly parts: SyncParts;
  readonly session: RecoverySession;
  readonly proven: ProvenGroup;
  /** The proven group's, with requests signed by the recovery key. */
  readonly transport: Transport;
}

export interface Opened {
  /** The epoch introduced last among those opened; null when none was. */
  readonly current: string | null;
  readonly unopened: number;
}

/** The accepted KeyEpoch ops. One whose body is missing or wrong is left out: it counts as unopened. */
async function epochOpsOf({ parts, proven, transport }: Recovering): Promise<{ ops: Op[]; unread: number }> {
  const ignored = new Set(proven.trust.ignored);
  const headers = proven.headers.filter((h) => h.trustType === "key-epoch" && !ignored.has(h.opId));
  const how = { deviceId: proven.trust.recoveryKey, syncGroupId: proven.syncGroupId, transport };
  const deps = syncDepsFor(parts, how);
  const ops: Op[] = [];
  let unread = 0;
  for (const header of headers) {
    const opened = await fetchAndOpen(deps, header);
    if (opened.kind === "opened") ops.push(opened.op);
    else unread += 1;
  }
  return { ops, unread };
}

/** Unwraps every epoch wrapped to the recovery key into this device's key ring. */
export async function unwrapEpochs(run: Recovering): Promise<Opened> {
  const { crypto } = run.parts;
  const { ops, unread } = await epochOpsOf(run);
  const recipient = run.session.publicKeys.signPublicKey;
  const epochs = new Set<string>();
  const open = new Set<string>();
  for (const { structure } of ops) {
    if (structure.type !== "key-epoch/v1") continue;
    epochs.add(structure.epochId);
    const wrap = structure.wrappedKeys.find((each) => each.recipient === recipient);
    if (wrap === undefined || open.has(structure.epochId)) continue;
    try {
      await run.session.unwrapKey(structure.epochId, wrap.wrapped);
      open.add(structure.epochId);
    } catch (error) {
      if (!(error instanceof CryptoError)) throw error;
    }
  }
  const current = currentEpoch(keyEpochViews(ops, run.proven.trust), (id) => open.has(id) && crypto.epochIds().includes(id));
  return { current, unopened: epochs.size - open.size + unread };
}

const latestOf = (stamps: readonly Hlc[]): Hlc =>
  stamps.reduce((latest, hlc) => (compareHlc(hlc, latest) > 0 ? hlc : latest), { wallMs: 0, counter: 0 });

/** Just after every trust header of the group: an earlier stamp could be ignored by the replay. */
export function addStamp({ parts, proven }: Recovering): Hlc {
  const latest = latestOf(proven.headers.map((header) => decodeHlc(header.hlc)));
  const wallMs = parts.clock.wallMs();
  if (isAheadOfLocal(latest, wallMs)) {
    throw new DeviceCommandError("The group's last device change is dated in the future. Check this device's clock.");
  }
  return latest.wallMs >= wallMs ? { wallMs: latest.wallMs, counter: latest.counter + 1 } : { wallMs, counter: 0 };
}

/**
 * The opId of this device's DeviceAdd: the one still waiting, or built and committed here. A waiting
 * one the relay does not have is built again: the recovery key is its author, and another device
 * restored since may have left its stamp behind for good.
 */
async function commitAdd(run: Recovering, stamp: Hlc, name: string): Promise<string> {
  const { parts, session, proven } = run;
  const { crypto, store } = parts;
  const author = session.publicKeys.signPublicKey;
  const device = crypto.device();
  const waiting = await store.sync.outbox(author, Math.max(1, await store.sync.outboxCount(author)));
  const stored = waiting.find(({ op }) => op.structure.type === "device-add/v1" && op.structure.key === device.deviceId);
  if (stored !== undefined) {
    const onRelay = stored.state === "headers-pushed" || proven.headers.some((h) => h.opId === stored.opId);
    if (onRelay) return stored.opId;
    await store.transact((tx) => tx.ops.discardUnpushed([stored.opId]));
  }
  const clock = stampingFrom(parts.clock, stamp);
  const as = { clock, device: { deviceId: author, syncGroupId: proven.syncGroupId } };
  const structure = { type: "device-add/v1" as const, key: device.deviceId, kemPublicKey: device.kemPublicKey, name };
  const op = buildOp(as, structure, null);
  const envelope = sealWith(crypto, proven.syncGroupId, op, (unsigned) => crypto.signHeader(unsigned, session));
  await store.transact((tx) => applySealed(tx, op, envelope));
  return op.opId;
}

/**
 * Commits the DeviceAdd and sends it in a request of its own. The recovery key is its author, not
 * only its signer: the relay wants rising stamps per author, and this one is stamped after the
 * group's last device change, which would leave every older unsent op of this device out of order.
 */
export async function enrollSelf(run: Recovering, stamp: Hlc, name: string): Promise<void> {
  const { parts, proven, transport } = run;
  const opId = await commitAdd(run, stamp, name);
  const how = { deviceId: run.session.publicKeys.signPublicKey, syncGroupId: proven.syncGroupId, transport };
  await pushOnly(syncDepsFor(parts, how), opId);
}
