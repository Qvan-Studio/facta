import { compareOrderKey } from "../../core/op/order.ts";
import { opSigner, type Op } from "../../core/op/types.ts";
import type { Envelope, OutboxEntry } from "../../core/ports/index.ts";
import { currentEpoch, keyEpochViews } from "../../core/trust/epochs.ts";
import { replayKeyEpochs, type KeyEpochDeps, type KeyEpochReplay } from "../key-epochs.ts";

/* Takes group ops the relay will never get out of the log, and the epochs that go with them. */

const PAGE = 500;

/** Sealed here and on no relay, under this device's key: sealing it again changes nothing anyone has. */
const mayReseal =
  (localDeviceId: string) =>
  ({ state, envelope }: OutboxEntry): boolean =>
    state === "sealed" && (envelope?.header.signerKey ?? localDeviceId) === localDeviceId;

/** The epochs that only the `gone` ops name. */
function lostEpochs(ops: readonly Op[], gone: ReadonlySet<string>): readonly string[] {
  const named = new Set<string>();
  const dropped = new Set<string>();
  for (const { opId, structure } of ops) {
    if (structure.type !== "key-epoch/v1") continue;
    (gone.has(opId) ? dropped : named).add(structure.epochId);
  }
  return [...dropped].filter((epochId) => !named.has(epochId));
}

/**
 * The epochs of the envelopes that wait under this device's id or went through whole. One that is
 * only sealed counts too: it may be on the relay, if the answer to its push was lost.
 */
async function sealedEpochs({ store, crypto, localDeviceId }: KeyEpochDeps): Promise<ReadonlySet<string>> {
  const found = new Set<string>();
  const note = (envelope: Envelope | null): void => {
    const epochId = envelope === null ? null : crypto.sealedEpoch(envelope.structureCiphertext);
    if (epochId !== null) found.add(epochId);
  };
  const count = await store.sync.outboxCount(localDeviceId);
  for (const entry of await store.sync.outbox(localDeviceId, Math.max(1, count))) note(entry.envelope);
  let after: Op | null = null;
  for (;;) {
    const page = await store.sync.snapshotEnvelopes(after, PAGE);
    for (const { envelope } of page) note(envelope);
    after = page.at(-1)?.op ?? null;
    if (page.length < PAGE) return found;
  }
}

/** Pairing hands every key over, so a device this one added since may seal with the epoch. */
function handedOver(ops: readonly Op[], epochId: string, self: string): boolean {
  const introduced = ops.filter((op) => op.structure.type === "key-epoch/v1" && op.structure.epochId === epochId);
  return ops.some(
    (add) =>
      add.structure.type === "device-add/v1" &&
      opSigner(add) === self &&
      introduced.some((op) => compareOrderKey(add, op) > 0),
  );
}

/** Those of `lost` whose keys nothing can need: deleting a key is final, so any doubt keeps it. */
async function unused(deps: KeyEpochDeps, ops: readonly Op[], lost: readonly string[]): Promise<readonly string[]> {
  if (lost.length === 0) return [];
  const sealed = await sealedEpochs(deps);
  return lost.filter((epochId) => !sealed.has(epochId) && !handedOver(ops, epochId, deps.localDeviceId));
}

/** Goes back from a lost current epoch, and gives what has to be sealed again. */
async function leaveLost(
  { store, crypto, localDeviceId }: KeyEpochDeps,
  replayed: KeyEpochReplay,
  gone: ReadonlySet<string>,
  lost: readonly string[],
): Promise<readonly string[]> {
  const rest = replayed.ops.filter((op) => !gone.has(op.opId));
  const held = new Set(crypto.epochIds());
  const previous = currentEpoch(keyEpochViews(rest, replayed.trust), (id) => held.has(id));
  // The epoch first: cut off in between, the next push takes up the one the log still names.
  if (previous !== null && lost.includes(crypto.currentEpochId() ?? "")) await crypto.setCurrentEpoch(previous);
  const count = await store.sync.outboxCount(localDeviceId);
  const waiting = await store.sync.outbox(localDeviceId, Math.max(1, count));
  return waiting.filter((entry) => !gone.has(entry.opId) && mayReseal(localDeviceId)(entry)).map((e) => e.opId);
}

/** A key that cannot be taken out is logged and left. The current one stays: there was none to go back to. */
async function discardKeys({ crypto, log }: KeyEpochDeps, epochIds: readonly string[]): Promise<void> {
  for (const epochId of epochIds) {
    if (epochId === crypto.currentEpochId()) continue;
    await crypto.discardEpoch(epochId).catch(() => log({ event: "epoch-key-kept" }));
  }
}

/**
 * An epoch that only the discarded ops introduced is named by no op any more, so nothing may stay
 * sealed with it: the current epoch goes back to the newest one the log still names, and what waits
 * to be sent is sealed again. Its key goes too, when nothing was ever sealed with it.
 */
export async function discardRefused(deps: KeyEpochDeps, opIds: readonly string[]): Promise<void> {
  const replayed = await replayKeyEpochs(deps);
  const gone = new Set(opIds);
  const lost = replayed === null ? [] : lostEpochs(replayed.ops, gone);
  // Asked before anything is resealed or removed, which would hide what was sealed.
  const spare = await unused(deps, replayed?.ops ?? [], lost);
  const reseal = replayed === null || lost.length === 0 ? [] : await leaveLost(deps, replayed, gone, lost);
  await deps.store.transact((tx) => {
    tx.ops.discardUnpushed(opIds);
    tx.sync.setPushState(reseal, "unsealed");
  });
  await discardKeys(deps, spare);
}
