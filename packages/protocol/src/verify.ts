import { ed25519 } from "@noble/curves/ed25519.js";
import { canonicalBytes, withoutSignature } from "./canonical.ts";
import { b64uDecode } from "./encoding.ts";
import { headerSignerKey, headerSigningInput, OpHeaderSchema, type OpHeader } from "./header.ts";

/*
 * Strict Ed25519 (RFC 8032) verification: `zip215: false` rejects non-canonical point encodings
 * that ZIP-215 would accept. This is a wire decision; changing it splits verifiers.
 */

const SIGNATURE_BYTES = 64;
const PUBLIC_KEY_BYTES = 32;

/** True only for a valid signature. Malformed keys or signatures return false, never throw. */
export function verifyEd25519(signature: string, message: Uint8Array, publicKey: string): boolean {
  const sig = b64uDecode(signature);
  const key = b64uDecode(publicKey);
  if (sig?.length !== SIGNATURE_BYTES || key?.length !== PUBLIC_KEY_BYTES) return false;
  try {
    return ed25519.verify(sig, message, key, { zip215: false });
  } catch {
    return false;
  }
}

/**
 * True only for a well-formed header signed by its signer. The shape is checked here, not left to
 * callers: otherwise a plain op carrying its own `signerKey` would verify under that key.
 */
export function verifyHeaderSignature(header: OpHeader): boolean {
  if (!OpHeaderSchema.safeParse(header).success) return false;
  try {
    return verifyEd25519(header.signature, headerSigningInput(header), headerSignerKey(header));
  } catch {
    return false;
  }
}

/** Verifies `obj.signature` over the JCS of `obj` without it. */
export function verifyObjectSignature<T extends { readonly signature: string }>(obj: T, publicKey: string): boolean {
  try {
    return verifyEd25519(obj.signature, canonicalBytes(withoutSignature(obj)), publicKey);
  } catch {
    return false;
  }
}
