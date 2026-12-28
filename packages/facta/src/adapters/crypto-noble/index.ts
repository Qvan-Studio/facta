import { b64uEncode, verifyEd25519, verifyHeaderSignature } from "@qvan-studio/facta-protocol";
import { CryptoError, type Crypto, type GroupKeys } from "../../core/ports/crypto.ts";
import { deviceResetOps } from "./device-reset.ts";
import { epochOps } from "./epochs.ts";
import { createKeyRing, type KeyRing } from "./key-ring.ts";
import { createPairingCrypto } from "./pairing.ts";
import { sha256Bytes } from "./primitives.ts";
import { createRecoverySession, deriveRecoveryKeys, generatePhrase, isValidPhrase } from "./recovery.ts";
import { openPart, sealClearPart, sealPart, sealedEpoch } from "./seal.ts";
import { signHeader, signWithDevice } from "./sign.ts";
import { createStagedIdentity } from "./staged-identity.ts";

/* The only production Crypto adapter: @noble/* and @scure/bip39 behind the core's port. */

export { KeyFileError, type KeyFileErrorCode } from "./errors.ts";
export { readKeyFile } from "./key-file.ts";

export interface NobleCryptoOptions {
  /** The key file is `<factaHome>/keys/device.json`; it must exist (#20 creates it). */
  readonly factaHome: string;
  readonly now?: () => number;
}

type Bodies = Pick<Crypto, "seal" | "sealClear" | "open" | "sealedEpoch" | "signHeader" | "verifyHeader" | "sign" | "verify" | "hash">;

/** The epoch `wanted`, else the current one. */
function sealingKey(ring: KeyRing, wanted?: string): { epochId: string; key: Uint8Array } {
  const { recovery, currentEpochId, epochs } = ring.state();
  if (recovery === null) throw new CryptoError("no-group", "this device has no sync group yet");
  const id = wanted ?? currentEpochId;
  const key = id === null ? undefined : epochs.get(id);
  if (id === null || key === undefined) throw new CryptoError("unknown-epoch", "there is no current epoch");
  return { epochId: id, key };
}

function bodyOps(ring: KeyRing): Bodies {
  return {
    hash: (bytes) => b64uEncode(sha256Bytes(bytes)),
    seal: (input) => {
      const { epochId, key } = sealingKey(ring, input.epochId);
      return sealPart(input, epochId, key);
    },
    sealClear: (input) => sealClearPart(input.plaintext),
    open: (input) => openPart(input, (epochId) => ring.state().epochs.get(epochId)),
    sealedEpoch,
    signHeader: (unsigned, signer) => signHeader(unsigned, ring.state(), signer),
    verifyHeader: verifyHeaderSignature,
    sign: (message) => signWithDevice(ring.state(), message),
    verify: verifyEd25519,
  };
}

type Identity = Pick<Crypto, "device" | "group" | "beginIdentity" | "pendingBootstrap" | "clearBootstrap">;

function identityOps(ring: KeyRing, now: () => number): Identity {
  const group = (): GroupKeys | null => {
    const { syncGroupId, recovery } = ring.state();
    return recovery === null ? null : { syncGroupId, recovery };
  };
  return {
    device: () => {
      const { deviceId, kem } = ring.state();
      return { deviceId, kemPublicKey: kem.publicKey };
    },
    group,
    beginIdentity: ({ recovery }) => {
      if (group() !== null) throw new CryptoError("group-exists", "sync keys already exist on this device");
      return createStagedIdentity({ ring, recovery, now });
    },
    pendingBootstrap: () => ring.state().bootstrap,
    async clearBootstrap() {
      ring.update(({ doc }) => {
        const { bootstrap, ...rest } = doc;
        return bootstrap === undefined ? null : (rest as typeof doc);
      });
    },
  };
}

export function createNobleCrypto(opts: NobleCryptoOptions): Crypto {
  const now = opts.now ?? Date.now;
  const ring = createKeyRing(opts.factaHome);
  const epochs = epochOps(ring, now);
  return {
    ...identityOps(ring, now),
    ...deviceResetOps(ring, now),
    ...bodyOps(ring),
    ...epochs,
    pairing: createPairingCrypto(ring),
    recovery: {
      generatePhrase,
      isValidPhrase,
      open: (phrase) =>
        createRecoverySession(deriveRecoveryKeys(phrase), (epochId, wrapped, kemSeed) =>
          epochs.unwrapWith(epochId, wrapped, kemSeed),
        ),
    },
  };
}
