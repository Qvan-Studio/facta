import type { HlcString } from "../hlc.ts";
import type { DeviceId, OpId, SyncGroupId } from "./ids.ts";
import type { Structure } from "./types.ts";

export type TrustType = "device-add" | "device-remove" | "key-epoch" | "recovery-rotate";

/** Plaintext, signed. Only what the relay needs (docs/design.md, "Op model"). */
export interface OpHeader {
  readonly v: 1;
  readonly opId: OpId;
  readonly hlc: HlcString;
  readonly deviceId: DeviceId; // the author
  readonly syncGroupId: SyncGroupId;
  readonly structureHash: string; // base64url SHA-256 of the structure ciphertext
  readonly contentHash: string; // base64url SHA-256 of the content ciphertext
  readonly trustType?: TrustType; // device-trust ops only
  readonly subjectKey?: DeviceId; // device-add, device-remove, recovery-rotate
  readonly signerKey?: DeviceId; // required on every trust op, absent otherwise; signer = signerKey ?? deviceId
  readonly signature: string; // base64url Ed25519 over JCS(header without `signature`)
}

export interface TrustFields {
  readonly trustType?: TrustType;
  readonly subjectKey?: DeviceId;
}

/** The header's trust fields for a structure. Keys are absent, never `undefined`. */
export function trustFieldsFor(structure: Structure): TrustFields {
  switch (structure.type) {
    case "device-add/v1":
      return { trustType: "device-add", subjectKey: structure.key };
    case "device-remove/v1":
      return { trustType: "device-remove", subjectKey: structure.key };
    case "recovery-rotate/v1":
      return { trustType: "recovery-rotate", subjectKey: structure.signPublicKey };
    case "key-epoch/v1":
      return { trustType: "key-epoch" };
    default:
      return {};
  }
}
