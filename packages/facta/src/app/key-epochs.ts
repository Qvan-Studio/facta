import { CryptoError, type Crypto, type GroupKeys, type Store } from "../core/ports/index.ts";
import type { TrustState } from "../core/trust.ts";
import { reduceGroup } from "../core/reduce/reduce-group.ts";
import { currentEpoch, keyEpochViews, type KeyEpochView } from "../core/trust/epochs.ts";
import type { Op } from "../core/op/types.ts";
import { heldAdds } from "./sync/trust.ts";

/*
 * The key-epoch intake (docs/design.md, "Devices and keys"): unwraps the epoch keys wrapped to
 * this device and picks the current epoch. Runs after every applied pull page and after local
 * trust ops.
 */

export interface KeyEpochEvent {
  readonly event: "bad-epoch-key" | "bad-device-key" | "rekeyed" | "rekey-skipped" | "epoch-key-kept";
  readonly opId?: string;
  readonly deviceId?: string;
  readonly why?: string; // a code: a CryptoError's, or why a re-key was skipped
}

export interface KeyEpochDeps {
  readonly store: Store;
  readonly crypto: Crypto;
  readonly localDeviceId: string;
  readonly log: (event: KeyEpochEvent) => void;
}

/**
 * The ids this device had before a reset, from the accepted DeviceAdds: each new id was added by the
 * one before, a device. Its KEM key stayed, so a wrap to one of them opens here too.
 */
function idsOf(ops: readonly Op[], trust: TrustState, deviceId: string): ReadonlySet<string> {
  const ignored = new Set(trust.ignored);
  const adds = ops.flatMap((op) =>
    op.structure.type === "device-add/v1" && !ignored.has(op.opId)
      ? [{ key: op.structure.key, author: op.deviceId, signer: op.signerKey ?? op.deviceId }]
      : [],
  );
  const devices = new Set(adds.map((add) => add.key));
  const ids = new Set([deviceId]);
  // A set visits what is added while it is walked, and adds nothing twice.
  for (const id of ids) {
    for (const add of adds) if (add.key === id && add.author === id && devices.has(add.signer)) ids.add(add.signer);
  }
  return ids;
}

/** Wraps in authorized ops only. A wrap that does not open is logged, never fatal. */
async function unwrapMine(deps: KeyEpochDeps, { ops, trust, views }: KeyEpochReplay): Promise<number> {
  const accepted = new Set(views.map((view) => view.opId));
  const mineIds = idsOf(ops, trust, deps.localDeviceId);
  let unwrapped = 0;
  for (const { opId, structure } of ops) {
    if (structure.type !== "key-epoch/v1" || !accepted.has(opId)) continue;
    const mine = structure.wrappedKeys.find((wrap) => mineIds.has(wrap.recipient));
    if (mine === undefined || deps.crypto.epochIds().includes(structure.epochId)) continue;
    try {
      await deps.crypto.unwrapKey(structure.epochId, mine.wrapped);
      unwrapped += 1;
    } catch (error) {
      if (!(error instanceof CryptoError)) throw error;
      deps.log({ event: "bad-epoch-key", opId, why: error.code });
    }
  }
  return unwrapped;
}

export interface KeyEpochReplay {
  readonly group: GroupKeys;
  readonly ops: readonly Op[];
  readonly trust: TrustState;
  /** The accepted KeyEpochs. */
  readonly views: readonly KeyEpochView[];
}

/** The stored group ops replayed, or null without a group. */
export async function replayKeyEpochs({ store, crypto }: KeyEpochDeps): Promise<KeyEpochReplay | null> {
  const group = crypto.group();
  if (group === null) return null;
  const ops = await store.ops.groupOps();
  const { trust } = reduceGroup(ops, group.recovery.signPublicKey);
  return { group, ops, trust, views: keyEpochViews(ops, trust) };
}

/** For unwrapping only: a key whose DeviceAdd is held may still send this device what opens it. */
async function withHeldAdds({ store }: KeyEpochDeps, replayed: KeyEpochReplay): Promise<KeyEpochReplay> {
  const { group, ops } = replayed;
  const genesisKey = group.recovery.signPublicKey;
  const headers = (await store.sync.pending()).map((entry) => entry.header);
  const { trust } = reduceGroup([...ops, ...heldAdds(headers)], genesisKey);
  return { ...replayed, trust, views: keyEpochViews(ops, trust) };
}

export async function absorbKeyEpochs(deps: KeyEpochDeps): Promise<{ unwrapped: number }> {
  const { crypto } = deps;
  const replayed = await replayKeyEpochs(deps);
  if (replayed === null) return { unwrapped: 0 };
  const { ops, views: authorized } = replayed;
  const unwrapped = await unwrapMine(deps, await withHeldAdds(deps, replayed));

  const held = new Set(crypto.epochIds());
  const next = currentEpoch(authorized, (epochId) => held.has(epochId));
  const present = crypto.currentEpochId();
  // A current epoch no stored op names is newer than the log (a pull cut short): it stays.
  const seen = ops.some(({ structure }) => structure.type === "key-epoch/v1" && structure.epochId === present);
  if (next !== null && next !== present && (present === null || seen)) await crypto.setCurrentEpoch(next);
  return { unwrapped };
}
