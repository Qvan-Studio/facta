import { fromHex, toHex, utf8 } from "@qvan-studio/facta-protocol";
import { CryptoError, type OpenInput, type SealInput } from "../../core/ports/crypto.ts";
import { BLOCK_BYTES, MAX_HEADS_PLAINTEXT_BYTES, pad, unpad } from "./padding.ts";
import { aeadDecrypt, aeadEncrypt, NONCE_BYTES, randomBytes, TAG_BYTES, wipe } from "./primitives.ts";

/*
 * The blob of one op part. A wire format: changing it breaks every stored op.
 *
 *   sealed: 0x01 | epoch id (16) | nonce (24) | XChaCha20-Poly1305(pad(plaintext))
 *   clear:  0x00 | pad(plaintext)        (KeyEpoch ops only: their keys are already wrapped)
 *
 * The additional data is "<opId>:<part>", so a part cannot be moved to another op or part.
 */

const CLEAR = 0x00;
const SEALED = 0x01;
const EPOCH_ID_BYTES = 16;
const HEADER_BYTES = 1 + EPOCH_ID_BYTES + NONCE_BYTES;

const aadFor = (opId: string, part: string): Uint8Array => utf8(`${opId}:${part}`);

function uuidToBytes(id: string): Uint8Array {
  return fromHex(id.replaceAll("-", ""));
}

function uuidFromBytes(bytes: Uint8Array): string {
  const hex = toHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function sealPart(input: SealInput, epochId: string, key: Uint8Array): Uint8Array {
  const padded = pad(input.plaintext, input.part === "snapshot-heads" ? MAX_HEADS_PLAINTEXT_BYTES : undefined);
  const nonce = randomBytes(NONCE_BYTES);
  const box = aeadEncrypt(key, nonce, aadFor(input.opId, input.part), padded);
  wipe(padded);
  // Set, not spread: a heads section runs to megabytes.
  const blob = new Uint8Array(HEADER_BYTES + box.length);
  blob[0] = SEALED;
  blob.set(uuidToBytes(epochId), 1);
  blob.set(nonce, 1 + EPOCH_ID_BYTES);
  blob.set(box, HEADER_BYTES);
  return blob;
}

export function sealClearPart(plaintext: Uint8Array): Uint8Array {
  const padded = pad(plaintext);
  const blob = new Uint8Array(1 + padded.length);
  blob[0] = CLEAR;
  blob.set(padded, 1);
  return blob;
}

export const sealedEpoch = (blob: Uint8Array): string | null =>
  blob[0] === SEALED && blob.length >= HEADER_BYTES ? uuidFromBytes(blob.subarray(1, 1 + EPOCH_ID_BYTES)) : null;

/** `blob` is untrusted: every failure is a CryptoError. */
export function openPart(input: OpenInput, keyFor: (epochId: string) => Uint8Array | undefined): Uint8Array {
  const { blob } = input;
  if (blob[0] === CLEAR) {
    if (input.allowClear !== true) throw new CryptoError("clear-not-allowed", "this part must be encrypted");
    return unpad(blob.subarray(1));
  }
  const boxBytes = blob.length - HEADER_BYTES - TAG_BYTES;
  if (blob[0] !== SEALED || boxBytes < BLOCK_BYTES || boxBytes % BLOCK_BYTES !== 0) {
    throw new CryptoError("malformed", "not a sealed part");
  }
  const epochId = uuidFromBytes(blob.subarray(1, 1 + EPOCH_ID_BYTES));
  const key = keyFor(epochId);
  if (key === undefined) throw new CryptoError("unknown-epoch", "no key for the epoch of this part", epochId);
  let padded: Uint8Array;
  try {
    const nonce = blob.subarray(1 + EPOCH_ID_BYTES, HEADER_BYTES);
    padded = aeadDecrypt(key, nonce, aadFor(input.opId, input.part), blob.subarray(HEADER_BYTES));
  } catch {
    throw new CryptoError("auth-failed", "the part does not decrypt");
  }
  const plaintext = unpad(padded);
  wipe(padded);
  return plaintext;
}
