import type {
  PairingAbort,
  PairingCommit,
  PairingEncap,
  PairingGrant,
  PairingIdentity,
  PairingNonce,
  PairingReveal,
  PairingSealed,
  PairingSlot,
} from "@qvan-studio/facta-protocol";

/*
 * Pairing (docs/design.md, "Pairing"): the crypto the Crypto port offers for it, and the relay's
 * mailbox the Transport port offers. The wire shapes are the protocol's; adapters parse them.
 */

export type { PairingAbort, PairingGrant, PairingIdentity, PairingSealed, PairingSlot };

/** The relay takes at most this much per mailbox slot (docs/design.md, "Pairing mailbox"). */
export const MAX_SLOT_BYTES = 65_536;
export type PairingAbortReason = PairingAbort["reason"];

export interface PairingMessages {
  "j-commit": PairingCommit;
  "a-reveal": PairingNonce;
  "j-reveal": PairingReveal;
  "a-encap": PairingEncap;
  "j-nonce": PairingNonce;
  "j-identity": PairingSealed;
  "a-grant": PairingSealed;
  "a-abort": PairingAbort;
  "j-abort": PairingAbort;
}

/** The mailbox is unsigned: whatever comes out of it is untrusted until the codes matched. */
export interface PairingMailbox {
  createMailbox(): Promise<{ mailboxId: string; expiresAtMs: number }>;
  /** `expired` also for a mailbox the relay does not know. */
  putSlot<S extends PairingSlot>(mailboxId: string, slot: S, body: PairingMessages[S]): Promise<"ok" | "taken" | "expired">;
  /** Null when nothing is there; `invalid` when what is there is not this slot's message. */
  getSlot<S extends PairingSlot>(mailboxId: string, slot: S): Promise<PairingMessages[S] | null | "expired" | "invalid">;
}

export interface PairingTranscript {
  readonly v: 1;
  readonly mailboxId: string;
  readonly commitment: string;
  readonly nonceA: string;
  readonly kemPublicKey: string;
  readonly nonceJ: string;
  readonly cipherText: string;
}

/** Opaque: the joiner's ephemeral secret key stays in the adapter. */
export interface EphemeralHandle {
  readonly kind: "pairing-ephemeral";
}
/** Opaque: the KEM shared secret stays in the adapter. */
export interface SessionSecret {
  readonly kind: "pairing-secret";
}

export type PairingSealedSlot = "j-identity" | "a-grant";
export interface SealedSlot {
  readonly nonce: string;
  readonly ciphertext: string;
}

export interface PairingSession {
  seal(slot: PairingSealedSlot, mailboxId: string, plaintext: Uint8Array): SealedSlot;
  /** Throws `CryptoError("auth-failed")` for another slot, mailbox or key, or a changed byte. */
  open(slot: PairingSealedSlot, mailboxId: string, sealed: SealedSlot): Uint8Array;
  /** With the device key, over the grant's canonical JSON. */
  signGrant(grant: Omit<PairingGrant, "signature">): PairingGrant;
  /** Against `grant.grantorDeviceId`; whether that device is trusted is the caller's question. */
  verifyGrant(grant: PairingGrant): boolean;
  /** Wipes secrets (best effort). */
  dispose(): void;
}

export interface PairingCrypto {
  /** 32 random bytes, base64url. */
  newNonce(): string;
  newEphemeral(): { readonly kemPublicKey: string; readonly handle: EphemeralHandle };
  commitment(kemPublicKey: string, nonce: string): string;
  /** Constant time. */
  checkCommitment(commitment: string, kemPublicKey: string, nonce: string): boolean;
  /** Throws `CryptoError("malformed")` for a bad public key. */
  encapsulate(kemPublicKey: string): { cipherText: string; secret: SessionSecret };
  /** Once per handle. */
  decapsulate(handle: EphemeralHandle, cipherText: string): SessionSecret;
  transcriptHash(transcript: PairingTranscript): string;
  /** Six digits. */
  sas(transcriptHash: string): string;
  /** Consumes the secret. */
  session(secret: SessionSecret, transcriptHash: string): PairingSession;
  /** The opened `j-identity`, or null when it is not one. */
  parseIdentity(plaintext: Uint8Array): PairingIdentity | null;
  /** The opened `a-grant`, or null when it is not one. */
  parseGrant(plaintext: Uint8Array): PairingGrant | null;
}
