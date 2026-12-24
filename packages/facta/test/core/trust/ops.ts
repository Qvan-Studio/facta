import type { Op, Structure } from "../../../src/core/op/types.ts";
import { hlcAt } from "../../support/ops.ts";

export const DEVICE_A = "A".repeat(43);
export const DEVICE_B = "B".repeat(43);
export const RECOVERY = "R".repeat(43);

function op(at: number, author: string, structure: Structure, signer: string): Op {
  const opId = `0194f7c2-0000-7000-8000-${String(at).padStart(6, "0")}${author.slice(0, 6) === "BBBBBB" ? "0b" : "0a"}${structure.type.length.toString().padStart(4, "0")}`;
  const signed = signer === author ? {} : { signerKey: signer };
  return { opId, hlc: hlcAt(1_700_000_000_000 + at), deviceId: author, ...signed, structure, content: null };
}

/** `signer` adds `key`; the recovery key signs the first device's own add. */
export const addOp = (at: number, key: string, signer: string, name = "device"): Op =>
  op(
    at,
    signer === RECOVERY ? key : signer,
    { type: "device-add/v1", key, kemPublicKey: `kem-${key.slice(0, 4)}`, name },
    signer,
  );

export const removeOp = (at: number, key: string, signer: string): Op =>
  op(at, signer, { type: "device-remove/v1", key }, signer);

export const epochOp = (at: number, author: string, epochId: string, recipients: readonly string[] = [author]): Op => {
  const wrappedKeys = recipients.map((recipient) => ({ recipient, wrapped: "AAAA" }));
  return op(at, author, { type: "key-epoch/v1", epochId, wrappedKeys }, author);
};

export const rotateOp = (at: number, signPublicKey: string, author: string): Op => {
  const structure = { type: "recovery-rotate/v1", signPublicKey, kemPublicKey: `kem-${signPublicKey.slice(0, 4)}` } as const;
  return op(at, author, structure, author);
};
