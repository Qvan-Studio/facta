import { CryptoError } from "../../core/ports/crypto.ts";

/* 4-byte big-endian length, the plaintext, then zeros up to a multiple of 256 bytes. */

export const MAX_PART_PLAINTEXT_BYTES = 262_144;
export const BLOCK_BYTES = 256;
const LENGTH_BYTES = 4;

export function pad(plaintext: Uint8Array): Uint8Array {
  if (plaintext.length > MAX_PART_PLAINTEXT_BYTES) {
    throw new CryptoError("too-large", `a part holds at most ${MAX_PART_PLAINTEXT_BYTES} bytes`);
  }
  const size = Math.ceil((LENGTH_BYTES + plaintext.length) / BLOCK_BYTES) * BLOCK_BYTES;
  const padded = new Uint8Array(size);
  new DataView(padded.buffer).setUint32(0, plaintext.length);
  padded.set(plaintext, LENGTH_BYTES);
  return padded;
}

/** Returns a copy of the plaintext. */
export function unpad(padded: Uint8Array): Uint8Array {
  const bad = (): CryptoError => new CryptoError("malformed", "bad padding");
  if (padded.length === 0 || padded.length % BLOCK_BYTES !== 0) throw bad();
  const length = new DataView(padded.buffer, padded.byteOffset, padded.byteLength).getUint32(0);
  if (length > padded.length - LENGTH_BYTES) throw bad();
  if (padded.subarray(LENGTH_BYTES + length).some((byte) => byte !== 0)) throw bad();
  return padded.slice(LENGTH_BYTES, LENGTH_BYTES + length);
}
