import { MAX_SNAPSHOT_BYTES } from "@qvan-studio/facta-protocol";
import { CryptoError } from "../../core/ports/crypto.ts";

/* 4-byte big-endian length, the plaintext, then zeros up to a multiple of 256 bytes. */

export const MAX_PART_PLAINTEXT_BYTES = 262_144;
/**
 * A snapshot's heads section is one part with a reference per head, so it is bounded by the
 * snapshot instead: the blob carries it in base64url, 3 bytes in every 4 characters.
 */
export const MAX_HEADS_PLAINTEXT_BYTES = (MAX_SNAPSHOT_BYTES / 4) * 3;
export const BLOCK_BYTES = 256;
const LENGTH_BYTES = 4;

export function pad(plaintext: Uint8Array, maxBytes = MAX_PART_PLAINTEXT_BYTES): Uint8Array {
  if (plaintext.length > maxBytes) {
    throw new CryptoError("too-large", `this part holds at most ${maxBytes} bytes`);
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
