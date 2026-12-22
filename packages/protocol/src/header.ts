import { z } from "zod";
import { canonicalBytes, withoutSignature } from "./canonical.ts";
import { deviceId, hlc, sha256Hash, signature, syncGroupId, uuidV7 } from "./schemas/primitives.ts";

/*
 * The signed, plaintext op header: only what the relay needs. The signature is Ed25519 over the
 * RFC 8785 serialization of every other field, including both part hashes and the trust fields.
 * Non-trust ops are signed by `deviceId`; a trust op names its signer in `signerKey`, which may
 * differ from the author (the first DeviceAdd is signed by the recovery key).
 */

export const TRUST_TYPES = ["device-add", "device-remove", "key-epoch", "recovery-rotate"] as const;
export type TrustType = (typeof TRUST_TYPES)[number];

export interface OpHeader {
  readonly v: 1; // header format version
  readonly opId: string; // UUIDv7
  readonly hlc: string; // HLC_RE
  readonly deviceId: string; // author device = its Ed25519 public key, b64u(32)
  readonly syncGroupId: string; // b64u(16)
  readonly structureHash: string; // b64u(32)
  readonly contentHash: string; // b64u(32)
  readonly trustType?: TrustType; // device-trust ops only
  readonly subjectKey?: string; // b64u(32); device-add, device-remove, recovery-rotate only
  readonly signerKey?: string; // b64u(32); required on every trust op, absent otherwise
  readonly signature: string; // b64u(64)
}
export type UnsignedOpHeader = Omit<OpHeader, "signature">;

const HeaderShape = z.strictObject({
  v: z.literal(1),
  opId: uuidV7,
  hlc,
  deviceId,
  syncGroupId,
  structureHash: sha256Hash,
  contentHash: sha256Hash,
  trustType: z.enum(TRUST_TYPES).optional(),
  subjectKey: deviceId.optional(),
  signerKey: deviceId.optional(),
  signature,
});

/** Parses to the exact `OpHeader`: absent optional keys stay absent (zod never adds `undefined`). */
export const OpHeaderSchema = HeaderShape.superRefine((h, ctx) => {
  const issue = (message: string): void => ctx.addIssue({ code: "custom", message });
  if (h.trustType === undefined) {
    if (h.subjectKey !== undefined || h.signerKey !== undefined) issue("trust fields need a trustType");
    return;
  }
  if (h.signerKey === undefined) issue("a trust op needs signerKey");
  if (h.trustType === "key-epoch" && h.subjectKey !== undefined) issue("key-epoch has no subjectKey");
  if (h.trustType !== "key-epoch" && h.subjectKey === undefined) issue(`${h.trustType} needs subjectKey`);
}) as unknown as z.ZodType<OpHeader>;

/** utf8(JCS(header without `signature`)): the bytes the signer signs. */
export function headerSigningInput(header: UnsignedOpHeader | OpHeader): Uint8Array {
  return canonicalBytes("signature" in header ? withoutSignature(header) : header);
}

/** The key that signed the header: `signerKey` on a trust op, the author otherwise. */
export function headerSignerKey(header: OpHeader): string {
  return header.signerKey ?? header.deviceId;
}
