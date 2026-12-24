import type { OutboxEntry } from "../../core/ports/index.ts";
import { currentEpoch, keyEpochViews } from "../../core/trust/epochs.ts";
import { replayKeyEpochs, type KeyEpochDeps } from "../key-epochs.ts";

/* Takes group ops the relay will never get out of the log, and the epochs that go with them. */

/** Sealed here and on no relay, under this device's key: sealing it again changes nothing anyone has. */
const mayReseal =
  (localDeviceId: string) =>
  ({ state, envelope }: OutboxEntry): boolean =>
    state === "sealed" && (envelope?.header.signerKey ?? localDeviceId) === localDeviceId;

/**
 * An epoch that only the discarded ops introduced is named by no op any more, so nothing may stay
 * sealed with it: the current epoch goes back to the newest one the log still names, and what waits
 * to be sent is sealed again.
 */
export async function discardRefused(deps: KeyEpochDeps, opIds: readonly string[]): Promise<void> {
  const { store, crypto, localDeviceId } = deps;
  const replayed = await replayKeyEpochs(deps);
  const gone = new Set(opIds);
  const rest = (replayed?.ops ?? []).filter((op) => !gone.has(op.opId));
  const named = new Set(rest.flatMap((op) => (op.structure.type === "key-epoch/v1" ? [op.structure.epochId] : [])));
  const lost = (replayed?.ops ?? []).flatMap((op) =>
    gone.has(op.opId) && op.structure.type === "key-epoch/v1" && !named.has(op.structure.epochId)
      ? [op.structure.epochId]
      : [],
  );
  let reseal: readonly string[] = [];
  if (lost.length > 0 && replayed !== null) {
    const held = new Set(crypto.epochIds());
    const previous = currentEpoch(keyEpochViews(rest, replayed.trust), (id) => held.has(id));
    // The epoch first: cut off in between, the next push takes up the one the log still names.
    if (previous !== null && lost.includes(crypto.currentEpochId() ?? "")) await crypto.setCurrentEpoch(previous);
    const count = await store.sync.outboxCount(localDeviceId);
    const waiting = await store.sync.outbox(localDeviceId, Math.max(1, count));
    reseal = waiting.filter((entry) => !gone.has(entry.opId) && mayReseal(localDeviceId)(entry)).map((e) => e.opId);
  }
  await store.transact((tx) => {
    tx.ops.discardUnpushed(opIds);
    tx.sync.setPushState(reseal, "unsealed");
  });
}
