/* Test-only body encryption: what a client does before anything reaches the relay. */
import { randomBytes } from "node:crypto";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";

export function seal(plaintext: string): Uint8Array {
  const key = randomBytes(32);
  const nonce = randomBytes(24);
  const sealed = xchacha20poly1305(key, nonce).encrypt(Buffer.from(plaintext, "utf8"));
  return Buffer.concat([nonce, sealed]);
}
