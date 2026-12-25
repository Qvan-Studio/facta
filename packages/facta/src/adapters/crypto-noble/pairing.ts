import {
  b64uDecode,
  b64uEncode,
  canonicalBytes,
  PairingGrantSchema,
  PairingIdentitySchema,
  utf8,
  verifyEd25519,
  withoutSignature,
} from "@qvan-studio/facta-protocol";
import { CryptoError } from "../../core/ports/crypto.ts";
import type {
  EphemeralHandle,
  PairingCrypto,
  PairingSealedSlot,
  PairingSession,
  SessionSecret,
} from "../../core/ports/pairing.ts";
import type { KeyRing } from "./key-ring.ts";
import {
  aeadDecrypt,
  aeadEncrypt,
  equalBytes,
  hkdfSha256,
  NONCE_BYTES,
  randomBytes,
  SEED_BYTES,
  sha256Bytes,
  wipe,
  xwingDecap,
  xwingEncap,
  xwingKeygen,
} from "./primitives.ts";
import { signWithDevice } from "./sign.ts";

/*
 * The pairing handshake's byte formats. The labels are wire decisions, frozen by
 * test/adapters/crypto-noble/vectors/pairing.json: changing one stops old and new devices pairing.
 */

const SAS_LABEL = "facta/pair/sas/v1";
const SESSION_LABEL = "facta/pair/key/v1";
const SAS_BYTES = 4;
const SAS_VALUES = 1_000_000;
const SAS_DIGITS = 6;
const AAD_LABEL: Readonly<Record<PairingSealedSlot, string>> = {
  "j-identity": "facta/pair/j-identity",
  "a-grant": "facta/pair/a-grant",
};

const bytesOf = (text: string): Uint8Array => {
  const bytes = b64uDecode(text);
  if (bytes === undefined) throw new CryptoError("malformed", "not base64url");
  return bytes;
};

export const pairingSessionKey = (sharedSecret: Uint8Array, transcriptHash: Uint8Array): Uint8Array =>
  hkdfSha256(sharedSecret, transcriptHash, utf8(SESSION_LABEL), SEED_BYTES);

function sasOf(transcriptHash: string): string {
  const out = hkdfSha256(bytesOf(transcriptHash), undefined, utf8(SAS_LABEL), SAS_BYTES);
  const value = new DataView(out.buffer, out.byteOffset, SAS_BYTES).getUint32(0, false) % SAS_VALUES;
  return String(value).padStart(SAS_DIGITS, "0");
}

const commitmentBytes = (kemPublicKey: string, nonce: string): Uint8Array =>
  sha256Bytes(canonicalBytes({ kemPublicKey, nonce }));

function parseJson(plaintext: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext)) as unknown;
  } catch {
    return undefined;
  }
}

function sealedSession(ring: KeyRing, key: Uint8Array): PairingSession {
  let disposed = false;
  const use = (): Uint8Array => {
    if (disposed) throw new Error("the pairing session is disposed");
    return key;
  };
  const aad = (slot: PairingSealedSlot, mailboxId: string): Uint8Array => utf8(`${AAD_LABEL[slot]}:${mailboxId}`);
  return {
    seal(slot, mailboxId, plaintext) {
      const nonce = randomBytes(NONCE_BYTES);
      const box = aeadEncrypt(use(), nonce, aad(slot, mailboxId), plaintext);
      return { nonce: b64uEncode(nonce), ciphertext: b64uEncode(box) };
    },
    open(slot, mailboxId, { nonce, ciphertext }) {
      const secretKey = use();
      try {
        return aeadDecrypt(secretKey, bytesOf(nonce), aad(slot, mailboxId), bytesOf(ciphertext));
      } catch {
        throw new CryptoError("auth-failed", "the pairing message does not decrypt");
      }
    },
    signGrant: (grant) => ({ ...grant, signature: signWithDevice(ring.state(), canonicalBytes(grant)) }),
    verifyGrant: (grant) =>
      verifyEd25519(grant.signature, canonicalBytes(withoutSignature(grant)), grant.grantorDeviceId),
    dispose: () => {
      disposed = true;
      wipe(key);
    },
  };
}

/** Secrets by the opaque handle that stands for them; `take` removes and returns one. */
function vault<H extends object>(): { put(handle: H, secret: Uint8Array): H; take(handle: H): Uint8Array } {
  const held = new WeakMap<H, Uint8Array>();
  return {
    put(handle, secret) {
      held.set(handle, secret);
      return handle;
    },
    take(handle) {
      const secret = held.get(handle);
      if (secret === undefined) throw new Error("the pairing secret is already used");
      held.delete(handle);
      return secret;
    },
  };
}

type Exchange = Pick<PairingCrypto, "newEphemeral" | "encapsulate" | "decapsulate" | "session">;

function exchange(ring: KeyRing): Exchange {
  const ephemerals = vault<EphemeralHandle>();
  const secrets = vault<SessionSecret>();
  const secretOf = (shared: Uint8Array): SessionSecret => secrets.put({ kind: "pairing-secret" }, shared);
  return {
    newEphemeral() {
      const seed = randomBytes(SEED_BYTES);
      const kemPublicKey = b64uEncode(xwingKeygen(seed).publicKey);
      return { kemPublicKey, handle: ephemerals.put({ kind: "pairing-ephemeral" }, seed) };
    },
    encapsulate(kemPublicKey) {
      let out: ReturnType<typeof xwingEncap>;
      try {
        out = xwingEncap(bytesOf(kemPublicKey));
      } catch {
        throw new CryptoError("malformed", "not an X-Wing public key");
      }
      return { cipherText: b64uEncode(out.cipherText), secret: secretOf(out.sharedSecret) };
    },
    decapsulate(handle, cipherText) {
      const seed = ephemerals.take(handle);
      try {
        return secretOf(xwingDecap(bytesOf(cipherText), seed));
      } catch {
        throw new CryptoError("malformed", "not an X-Wing ciphertext");
      } finally {
        wipe(seed);
      }
    },
    session(secret, transcriptHash) {
      const shared = secrets.take(secret);
      const key = pairingSessionKey(shared, bytesOf(transcriptHash));
      wipe(shared);
      return sealedSession(ring, key);
    },
  };
}

export function createPairingCrypto(ring: KeyRing): PairingCrypto {
  return {
    ...exchange(ring),
    newNonce: () => b64uEncode(randomBytes(SEED_BYTES)),
    commitment: (kemPublicKey, nonce) => b64uEncode(commitmentBytes(kemPublicKey, nonce)),
    checkCommitment(commitment, kemPublicKey, nonce) {
      const claimed = b64uDecode(commitment);
      const actual = commitmentBytes(kemPublicKey, nonce);
      return claimed !== undefined && claimed.length === actual.length && equalBytes(claimed, actual);
    },
    transcriptHash: (transcript) => b64uEncode(sha256Bytes(canonicalBytes(transcript))),
    sas: sasOf,
    parseIdentity: (plaintext) => PairingIdentitySchema.safeParse(parseJson(plaintext)).data ?? null,
    parseGrant: (plaintext) => PairingGrantSchema.safeParse(parseJson(plaintext)).data ?? null,
  };
}
