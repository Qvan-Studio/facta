import { b64u, b64uDecode, publicKey, syncGroupId, uuidV7 } from "@qvan-studio/facta-protocol";
import { z } from "zod";
import { CryptoError, type Crypto, type GroupKeys } from "../../core/ports/crypto.ts";
import type { KeyRing } from "./key-ring.ts";
import { equalBytes, wipe, XWING_PUBLIC_KEY_BYTES } from "./primitives.ts";
import { epochEntry, newEpoch } from "./staged-identity.ts";
import { unwrapEpochKey, wrapEpochKey } from "./wrap.ts";

/* The epoch keys on this device: created, wrapped to others, or unwrapped from them. */

/** What a joiner adopts comes from another machine. */
const GroupKeysSchema = z.object({
  syncGroupId,
  recovery: z.object({ signPublicKey: publicKey, kemPublicKey: b64u(XWING_PUBLIC_KEY_BYTES) }),
});

type Epochs = Pick<
  Crypto,
  "epochIds" | "currentEpochId" | "createEpoch" | "discardEpoch" | "setCurrentEpoch" | "wrapKey" | "unwrapKey" | "adoptGroup" | "abandonUnregisteredGroup"
> & { unwrapWith(epochId: string, wrapped: string, kemSeed: Uint8Array): void };

const unknownEpoch = (): CryptoError => new CryptoError("unknown-epoch", "no key for that epoch");

function addEpoch(ring: KeyRing, epochId: string, key: Uint8Array, nowMs: number): void {
  ring.update(({ doc, state }) => {
    const known = state.epochs.get(epochId);
    if (known === undefined) return { ...doc, epochs: [...(doc.epochs ?? []), epochEntry(epochId, key, nowMs)] };
    if (!equalBytes(known, key)) throw new CryptoError("malformed", "that epoch already has another key");
    return null;
  });
}

function unwrapper(ring: KeyRing, now: () => number): Epochs["unwrapWith"] {
  return (epochId, wrapped, kemSeed) => {
    if (!uuidV7.safeParse(epochId).success) throw new CryptoError("malformed", "not an epoch id");
    const key = unwrapEpochKey(epochId, wrapped, kemSeed); // the X-Wing secret key is the seed
    addEpoch(ring, epochId, key, now());
    wipe(key);
  };
}

function adopt(ring: KeyRing, group: GroupKeys, currentEpochId: string): void {
  const parsed = GroupKeysSchema.safeParse(group);
  if (!parsed.success) throw new CryptoError("malformed", "not a sync group");
  ring.update(({ doc, state }) => {
    if (state.recovery !== null) throw new CryptoError("group-exists", "this device is already in a sync group");
    if (!state.epochs.has(currentEpochId)) throw unknownEpoch();
    const { syncGroupId: id, recovery } = parsed.data;
    return { ...doc, group: { ...doc.group, syncGroupId: id, recovery }, currentEpochId };
  });
}

/** The key file as `beginIdentity` found it, with the device keys and syncGroupId kept. */
function abandon(ring: KeyRing): void {
  ring.update(({ doc, state }) => {
    if (state.recovery === null) return null;
    if (state.bootstrap === null) throw new CryptoError("group-exists", "this device is already in a sync group");
    const { bootstrap: _, epochs: __, currentEpochId: ___, ...rest } = doc;
    const { recovery: ____, ...group } = doc.group;
    return { ...rest, group } as typeof doc;
  });
}

function discard(ring: KeyRing, epochId: string): void {
  ring.update(({ doc, state }) => {
    if (state.currentEpochId === epochId) throw new CryptoError("malformed", "the current epoch stays in the key file");
    if (!state.epochs.has(epochId)) return null;
    return { ...doc, epochs: doc.epochs?.filter((epoch) => epoch.epochId !== epochId) };
  });
}

export function epochOps(ring: KeyRing, now: () => number): Epochs {
  const unwrapWith = unwrapper(ring, now);
  return {
    unwrapWith,
    epochIds: () => [...ring.state().epochs.keys()],
    currentEpochId: () => ring.state().currentEpochId,
    async createEpoch() {
      if (ring.state().recovery === null) throw new CryptoError("no-group", "this device has no sync group yet");
      const { epochId, key } = newEpoch(now());
      addEpoch(ring, epochId, key, now());
      wipe(key);
      return epochId;
    },
    async discardEpoch(epochId) {
      discard(ring, epochId);
    },
    async setCurrentEpoch(epochId) {
      ring.update(({ doc, state }) => {
        if (!state.epochs.has(epochId)) throw unknownEpoch();
        return { ...doc, currentEpochId: epochId };
      });
    },
    wrapKey(epochId, recipientKemPublicKey) {
      const key = ring.state().epochs.get(epochId);
      if (key === undefined) throw unknownEpoch();
      return wrapEpochKey(epochId, key, b64uDecode(recipientKemPublicKey) ?? new Uint8Array(0));
    },
    async unwrapKey(epochId, wrapped) {
      unwrapWith(epochId, wrapped, ring.state().kem.seed);
    },
    async abandonUnregisteredGroup() {
      abandon(ring);
    },
    async adoptGroup(group, currentEpochId) {
      adopt(ring, group, currentEpochId);
    },
  };
}
