import { describe, expect, it } from "vitest";
import { fromHex, toHex } from "@qvan-studio/facta-protocol";
import {
  aeadDecrypt,
  aeadEncrypt,
  ed25519Keygen,
  ed25519Sign,
  hkdfSha256,
  mnemonicSeed,
  xwingDecap,
  xwingEncap,
  xwingKeygen,
} from "../../../src/adapters/crypto-noble/primitives.ts";
import kat from "./vectors/kat.json" with { type: "json" };

/* Published vectors (each group names its source), run through the wrappers the adapter uses. */

describe("known answers", () => {
  it.each(kat.ed25519.vectors)("Ed25519 $name", (v) => {
    const key = ed25519Keygen(fromHex(v.secretKey));
    expect(toHex(key.publicKey)).toBe(v.publicKey);
    expect(toHex(ed25519Sign(fromHex(v.message), key.secretKey))).toBe(v.signature);
  });

  it.each(kat.xwing.vectors)("X-Wing seed $seed", (v) => {
    const key = xwingKeygen(fromHex(v.seed));
    expect(toHex(key.publicKey)).toBe(v.pk);
    const sent = xwingEncap(key.publicKey, fromHex(v.eseed));
    expect(toHex(sent.cipherText)).toBe(v.ct);
    expect(toHex(sent.sharedSecret)).toBe(v.ss);
    expect(toHex(xwingDecap(fromHex(v.ct), key.secretKey))).toBe(v.ss);
  });

  it.each(kat.xchacha20poly1305.vectors)("XChaCha20-Poly1305", (v) => {
    const args = [fromHex(v.key), fromHex(v.nonce), fromHex(v.aad)] as const;
    expect(toHex(aeadEncrypt(...args, fromHex(v.plaintext)))).toBe(v.ciphertext + v.tag);
    expect(toHex(aeadDecrypt(...args, fromHex(v.ciphertext + v.tag)))).toBe(v.plaintext);
  });

  it.each(kat.hkdfSha256.vectors)("HKDF-SHA256", (v) => {
    const okm = hkdfSha256(fromHex(v.ikm), fromHex(v.salt), fromHex(v.info), v.length);
    expect(toHex(okm)).toBe(v.okm);
  });

  it("has 24-word BIP-39 vectors", () => expect(kat.bip39.vectors).toHaveLength(8));

  it.each(kat.bip39.vectors)("BIP-39 seed of entropy $entropy", (v) => {
    expect(toHex(mnemonicSeed(v.mnemonic, kat.bip39.passphrase))).toBe(v.seed);
  });
});
