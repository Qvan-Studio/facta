import { b64uDecode, b64uEncode } from "@qvan-studio/facta-protocol";
import { newUuidV7 } from "../../core/op/ids.ts";
import { CryptoError, type RecoveryPublicKeys, type SealedBootstrap, type StagedIdentity } from "../../core/ports/crypto.ts";
import type { LoadedKeys } from "./key-file.ts";
import type { KeyRing } from "./key-ring.ts";
import { encodeBootstrap, type KeyDocument } from "./key-schema.ts";
import { randomBytes, SEED_BYTES, wipe } from "./primitives.ts";
import { sealClearPart, sealPart } from "./seal.ts";
import { signGenesis, signHeader } from "./sign.ts";
import { wrapEpochKey } from "./wrap.ts";

/* A first device's recovery keys and first epoch: in memory until one atomic key-file write. */

const UUID_RANDOM_BYTES = 10;

export const newEpoch = (nowMs: number): { epochId: string; key: Uint8Array } => ({
  epochId: newUuidV7(nowMs, randomBytes(UUID_RANDOM_BYTES)),
  key: randomBytes(SEED_BYTES),
});

export const epochEntry = (epochId: string, key: Uint8Array, addedAtMs: number) => ({
  epochId,
  key: b64uEncode(key),
  addedAtMs,
});

export interface StagedOptions {
  readonly ring: KeyRing;
  readonly recovery: RecoveryPublicKeys;
  readonly now: () => number;
}

interface NewGroup {
  readonly syncGroupId: string;
  readonly recovery: RecoveryPublicKeys;
  readonly epochId: string;
  readonly key: Uint8Array;
}

/** The file with the staged group in it; another process must not have created one meanwhile. */
function withGroup({ doc, state }: LoadedKeys, next: NewGroup, bootstrap: SealedBootstrap, nowMs: number): KeyDocument {
  if (state.recovery !== null || state.syncGroupId !== next.syncGroupId) {
    throw new CryptoError("group-exists", "sync keys already exist on this device");
  }
  return {
    ...doc,
    group: { ...doc.group, recovery: { ...next.recovery } },
    epochs: [...(doc.epochs ?? []), epochEntry(next.epochId, next.key, nowMs)],
    currentEpochId: next.epochId,
    bootstrap: encodeBootstrap(bootstrap),
  };
}

export function createStagedIdentity({ ring, recovery, now }: StagedOptions): StagedIdentity {
  const { deviceId, kem, syncGroupId, signSeed } = ring.state();
  const { epochId, key } = newEpoch(now());
  let finished = false;
  const use = <T>(value: T): T => {
    if (finished) throw new Error("the staged identity is finished");
    return value;
  };
  const finish = (): void => {
    finished = true;
    wipe(key);
  };
  const stagedKey = (id: string): Uint8Array => {
    const found = use(id === epochId ? key : ring.state().epochs.get(id));
    if (found === undefined) throw new CryptoError("unknown-epoch", "no key for that epoch");
    return found;
  };
  return {
    device: { deviceId, kemPublicKey: kem.publicKey },
    group: { syncGroupId, recovery },
    epochId,
    seal: (input) => sealPart(input, epochId, use(key)),
    sealClear: (input) => use(sealClearPart(input.plaintext)),
    signHeader: (unsigned, signer) => signHeader(unsigned, use({ deviceId, signSeed }), signer),
    signGenesis: (genesis, signer) => use(signGenesis(genesis, signer)),
    wrapKey: (id, recipient) => wrapEpochKey(id, stagedKey(id), b64uDecode(recipient) ?? new Uint8Array(0)),
    async commit(bootstrap) {
      use(null);
      ring.update((current) => withGroup(current, { syncGroupId, recovery, epochId, key }, bootstrap, now()));
      finish();
    },
    discard: () => {
      if (!finished) finish();
    },
  };
}
