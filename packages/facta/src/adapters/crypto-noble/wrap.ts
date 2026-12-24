import { b64uDecode, b64uEncode, utf8 } from "@qvan-studio/facta-protocol";
import { CryptoError } from "../../core/ports/crypto.ts";
import {
  aeadDecrypt,
  aeadEncrypt,
  hkdfSha256,
  NONCE_BYTES,
  randomBytes,
  SEED_BYTES,
  TAG_BYTES,
  wipe,
  XWING_CIPHERTEXT_BYTES,
  xwingDecap,
  xwingEncap,
} from "./primitives.ts";

/*
 * An epoch key wrapped to one recipient's X-Wing public key, as b64u of
 * 0x01 | X-Wing ciphertext (1120) | nonce (24) | XChaCha20-Poly1305(epoch key) (48).
 * The label is a wire decision: changing it makes every wrapped key unreadable.
 */

const VERSION = 0x01;
const LABEL = "facta/wrap/v1";
const NONCE_AT = 1 + XWING_CIPHERTEXT_BYTES;
const BOX_AT = NONCE_AT + NONCE_BYTES;
export const WRAPPED_BYTES = BOX_AT + SEED_BYTES + TAG_BYTES;

const aadFor = (epochId: string): Uint8Array => utf8(`${LABEL}:${epochId}`);

function encapsulate(recipient: Uint8Array): { cipherText: Uint8Array; sharedSecret: Uint8Array } {
  try {
    return xwingEncap(recipient);
  } catch {
    throw new CryptoError("malformed", "not an X-Wing public key");
  }
}

export function wrapEpochKey(epochId: string, epochKey: Uint8Array, recipientPublicKey: Uint8Array): string {
  const { cipherText, sharedSecret } = encapsulate(recipientPublicKey);
  const key = hkdfSha256(sharedSecret, undefined, utf8(LABEL), SEED_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  const box = aeadEncrypt(key, nonce, aadFor(epochId), epochKey);
  wipe(sharedSecret, key);
  return b64uEncode(Uint8Array.from([VERSION, ...cipherText, ...nonce, ...box]));
}

/** `wrapped` is untrusted. A wrong recipient, epoch id or any changed byte is `auth-failed`. */
export function unwrapEpochKey(epochId: string, wrapped: string, secretKey: Uint8Array): Uint8Array {
  const bytes = b64uDecode(wrapped);
  if (bytes?.length !== WRAPPED_BYTES) throw new CryptoError("malformed", "not a wrapped key");
  const failed = new CryptoError("auth-failed", "the wrapped key does not decrypt");
  if (bytes[0] !== VERSION) throw failed;
  let sharedSecret: Uint8Array | undefined;
  let key: Uint8Array | undefined;
  try {
    sharedSecret = xwingDecap(bytes.subarray(1, NONCE_AT), secretKey);
    key = hkdfSha256(sharedSecret, undefined, utf8(LABEL), SEED_BYTES);
    return aeadDecrypt(key, bytes.subarray(NONCE_AT, BOX_AT), aadFor(epochId), bytes.subarray(BOX_AT));
  } catch {
    throw failed;
  } finally {
    wipe(...[sharedSecret, key].filter((buffer) => buffer !== undefined));
  }
}
