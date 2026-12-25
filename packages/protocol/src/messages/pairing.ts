import { z } from "zod";
import { b64u, CROCKFORD32_RE, deviceId, publicKey, signature, syncGroupId, timestampMs, uuidV7 } from "../schemas/primitives.ts";

/* Shapes only. Who writes which slot, and when, is the pairing state machine's concern. */

export const PAIRING_SLOTS = ["j-commit", "a-reveal", "j-reveal", "a-encap", "j-nonce", "j-identity", "a-grant", "a-abort", "j-abort"] as const;
export type PairingSlot = (typeof PAIRING_SLOTS)[number];

export const MAX_GRANT_EPOCHS = 1000;
const KEM_PUBLIC_KEY = b64u(1216); // X-Wing public key
const KEM_CIPHERTEXT = b64u(1120); // X-Wing ciphertext

/** 16 random bytes as uppercase Crockford base32. */
export const mailboxId = z.string().regex(CROCKFORD32_RE);

export const CreateMailboxResponseSchema = z.strictObject({ mailboxId, expiresAtMs: timestampMs });
export type CreateMailboxResponse = z.infer<typeof CreateMailboxResponseSchema>;

export const PairingCommitSchema = z.strictObject({ v: z.literal(1), commitment: b64u(32) });
/** Slots `a-reveal` and `j-nonce`. */
export const PairingNonceSchema = z.strictObject({ v: z.literal(1), nonce: b64u(32) });
/** Slot `j-reveal`. */
export const PairingRevealSchema = z.strictObject({ v: z.literal(1), kemPublicKey: KEM_PUBLIC_KEY });
/** Slot `a-encap`. */
export const PairingEncapSchema = z.strictObject({ v: z.literal(1), cipherText: KEM_CIPHERTEXT });
/** Slots `j-identity` and `a-grant`. */
export const PairingSealedSchema = z.strictObject({ v: z.literal(1), nonce: b64u(24), ciphertext: z.string().min(1) });
export const PairingAbortSchema = z.strictObject({
  v: z.literal(1),
  reason: z.enum(["codes-dont-match", "cancelled", "timeout", "protocol-error"]),
});

/** Plaintext inside `j-identity`. */
export const PairingIdentitySchema = z.strictObject({
  deviceId,
  kemPublicKey: KEM_PUBLIC_KEY,
  deviceName: z.string().min(1).max(64),
});

/** Plaintext inside `a-grant`. */
export const PairingGrantSchema = z.strictObject({
  type: z.literal("facta-pairing-grant"),
  syncGroupId,
  grantorDeviceId: deviceId,
  deviceAddOpId: uuidV7,
  recovery: z.strictObject({ signPublicKey: publicKey, kemPublicKey: KEM_PUBLIC_KEY }),
  currentEpochId: uuidV7,
  epochs: z.array(z.strictObject({ epochId: uuidV7, wrapped: z.string().min(1) })).min(1).max(MAX_GRANT_EPOCHS),
  signature,
});

export type PairingCommit = z.infer<typeof PairingCommitSchema>;
export type PairingNonce = z.infer<typeof PairingNonceSchema>;
export type PairingReveal = z.infer<typeof PairingRevealSchema>;
export type PairingEncap = z.infer<typeof PairingEncapSchema>;
export type PairingSealed = z.infer<typeof PairingSealedSchema>;
export type PairingAbort = z.infer<typeof PairingAbortSchema>;
export type PairingIdentity = z.infer<typeof PairingIdentitySchema>;
export type PairingGrant = z.infer<typeof PairingGrantSchema>;
