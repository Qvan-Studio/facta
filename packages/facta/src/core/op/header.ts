import type { DeviceId } from "./ids.ts";
import type { Structure } from "./types.ts";
import type { TrustType } from "@qvan-studio/facta-protocol";

/*
 * The plaintext, signed header and its trust types live in packages/protocol, the one wire
 * contract the client and the relay share. The core re-exports them type-only (it may import
 * protocol types, never values). The core's id aliases (DeviceId, OpId, ...) are plain strings,
 * so this is the same type the core used before the move.
 */
export type { OpHeader, TrustType } from "@qvan-studio/facta-protocol";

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
