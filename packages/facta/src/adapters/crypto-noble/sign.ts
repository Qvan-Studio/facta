import {
  b64uEncode,
  canonicalBytes,
  headerSigningInput,
  type OpHeader,
  type UnsignedOpHeader,
} from "@qvan-studio/facta-protocol";
import { CryptoError, type GroupGenesisWire, type RecoverySession } from "../../core/ports/crypto.ts";
import { ed25519Sign } from "./primitives.ts";

/* Signatures over the protocol's canonical bytes. */

export interface DeviceSigner {
  readonly deviceId: string;
  readonly signSeed: Uint8Array;
}

export const signWithDevice = (device: DeviceSigner, message: Uint8Array): string =>
  b64uEncode(ed25519Sign(message, device.signSeed));

/** `signerKey` must name the key that signs: the recovery key, or this device (or be absent). */
export function signHeader(unsigned: UnsignedOpHeader, device: DeviceSigner, signer?: RecoverySession): OpHeader {
  const named = unsigned.signerKey;
  const matches =
    signer === undefined ? named === undefined || named === device.deviceId : named === signer.publicKeys.signPublicKey;
  if (!matches) throw new CryptoError("malformed", "signerKey does not name the signing key");
  const input = headerSigningInput(unsigned);
  const signature = signer === undefined ? signWithDevice(device, input) : signer.sign(input);
  return { ...unsigned, signature };
}

export function signGenesis(
  genesis: Omit<GroupGenesisWire, "signature">,
  signer: RecoverySession,
): GroupGenesisWire {
  if (genesis.recoverySignKey !== signer.publicKeys.signPublicKey) {
    throw new CryptoError("malformed", "the genesis names another recovery key");
  }
  return { ...genesis, signature: signer.sign(canonicalBytes(genesis)) };
}
