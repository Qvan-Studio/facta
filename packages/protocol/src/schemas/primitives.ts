import { z } from "zod";
import { b64uDecode } from "../encoding.ts";

/* Shape rules for every id and binary field on the wire (README, "Decided encodings"). */

export const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const HLC_RE = /^[0-9a-z]{9}-[0-9a-z]{4}$/;
export const B64U_RE = /^[A-Za-z0-9_-]*$/;
export const CROCKFORD32_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** Characters in the unpadded base64url form of `bytes` bytes. 16 → 22, 32 → 43, 64 → 86, 1120 → 1494, 1216 → 1622. */
export const b64uLength = (bytes: number): number => Math.ceil((bytes * 4) / 3);

/** A strictly decoded base64url string of exactly `bytes` bytes. */
export function b64u(bytes: number): z.ZodString {
  return z
    .string()
    .length(b64uLength(bytes))
    .regex(B64U_RE)
    .refine((text) => b64uDecode(text)?.length === bytes, { message: "not canonical base64url" });
}

export const uuidV7 = z.string().regex(UUID_V7_RE);
export const hlc = z.string().regex(HLC_RE);
/** A device's Ed25519 public key; the device id is the key. */
export const deviceId = b64u(32);
export const syncGroupId = b64u(16);
export const sha256Hash = b64u(32);
export const signature = b64u(64);
export const publicKey = b64u(32);
export const timestampMs = z.number().int().nonnegative();
