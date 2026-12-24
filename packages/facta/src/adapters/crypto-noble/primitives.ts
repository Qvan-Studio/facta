import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { equalBytes, randomBytes } from "@noble/ciphers/utils.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ml_kem768_x25519 } from "@noble/post-quantum/hybrid.js";
import { mnemonicToSeedSync } from "@scure/bip39";

/*
 * Thin wrappers over the noble libraries, so the known-answer tests run exactly what the adapter
 * runs. `ml_kem768_x25519` is X-Wing. It is not independently audited and does not claim constant
 * time (SECURITY.md, "Dependencies").
 */

export { equalBytes, randomBytes };
export const SEED_BYTES = 32;
export const NONCE_BYTES = 24;
export const TAG_BYTES = 16;
export const XWING_PUBLIC_KEY_BYTES = 1216;
export const XWING_CIPHERTEXT_BYTES = 1120;

export interface KeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

/** Best effort only: JavaScript cannot reliably zeroize memory (the noble READMEs say so). */
export function wipe(...buffers: readonly Uint8Array[]): void {
  for (const buffer of buffers) buffer.fill(0);
}

export const ed25519Keygen = (seed: Uint8Array): KeyPair => ed25519.keygen(seed);
export const ed25519Sign = (message: Uint8Array, secretKey: Uint8Array): Uint8Array =>
  ed25519.sign(message, secretKey);

/** The secret key is the 32-byte seed. */
export const xwingKeygen = (seed: Uint8Array): KeyPair => ml_kem768_x25519.keygen(seed);
/** `eseed` (64 bytes) is for the known-answer tests only; production draws fresh randomness. */
export const xwingEncap = (
  publicKey: Uint8Array,
  eseed?: Uint8Array,
): { cipherText: Uint8Array; sharedSecret: Uint8Array } => ml_kem768_x25519.encapsulate(publicKey, eseed);
/** A wrong key returns a different secret, not an error: only the AEAD tag detects it. */
export const xwingDecap = (cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array =>
  ml_kem768_x25519.decapsulate(cipherText, secretKey);

export const aeadEncrypt = (key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Uint8Array =>
  xchacha20poly1305(key, nonce, aad).encrypt(plaintext);
/** Throws on a bad tag. */
export const aeadDecrypt = (key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, box: Uint8Array): Uint8Array =>
  xchacha20poly1305(key, nonce, aad).decrypt(box);

export const sha256Bytes = (bytes: Uint8Array): Uint8Array => sha256(bytes);
export const hkdfSha256 = (
  ikm: Uint8Array,
  salt: Uint8Array | undefined,
  info: Uint8Array,
  length: number,
): Uint8Array => hkdf(sha256, ikm, salt, info, length);

/** BIP-39: PBKDF2-HMAC-SHA512, 2048 rounds, 64 bytes. */
export const mnemonicSeed = (phrase: string, passphrase = ""): Uint8Array => mnemonicToSeedSync(phrase, passphrase);
