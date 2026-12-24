import { trustFieldsFor, type OpHeader } from "../core/op/header.ts";
import { opToParts } from "../core/op/schemas.ts";
import type { Op } from "../core/op/types.ts";
import type { Crypto, Envelope, PartName, StoreTx } from "../core/ports/index.ts";
import { applyOpsInTx } from "./apply-ops.ts";

/*
 * One op to its envelope. Sealing is random, so it happens once per op: a second sealing would give
 * other hashes than the header already signed.
 */

type UnsignedOpHeader = Parameters<Crypto["signHeader"]>[0];

/**
 * `sign` makes the header's signature: with this device's key, the recovery key or the old device key.
 * `epochId` seals with that epoch instead of the current one.
 */
export function sealWith(
  crypto: Crypto,
  syncGroupId: string,
  op: Op,
  sign: (unsigned: UnsignedOpHeader) => OpHeader,
  epochId?: string,
): Envelope {
  const parts = opToParts(op);
  // A KeyEpoch's keys are already wrapped, and a new device needs it before it has any key.
  const clear = op.structure.type === "key-epoch/v1";
  const seal = (part: PartName, value: unknown): Uint8Array => {
    const plaintext = new TextEncoder().encode(JSON.stringify(value));
    const input = { opId: op.opId, part, plaintext, ...(epochId === undefined ? {} : { epochId }) };
    return clear ? crypto.sealClear(input) : crypto.seal(input);
  };
  const structureCiphertext = seal("structure", parts.structure);
  const contentCiphertext = seal("content", parts.content);
  const trust = trustFieldsFor(op.structure);
  const header = sign({
    v: 1,
    opId: op.opId,
    hlc: op.hlc,
    deviceId: op.deviceId,
    syncGroupId,
    structureHash: crypto.hash(structureCiphertext),
    contentHash: crypto.hash(contentCiphertext),
    ...trust,
    ...(trust.trustType === undefined ? {} : { signerKey: op.signerKey ?? op.deviceId }),
  });
  return { header, structureCiphertext, contentCiphertext };
}

/**
 * For an op whose signer is not this device's key: stored together with its envelope, so it is sent
 * as it is. Call inside `store.transact`.
 */
export function applySealed(tx: StoreTx, op: Op, envelope: Envelope): void {
  applyOpsInTx(tx, [op]);
  tx.sync.saveEnvelope(op.opId, envelope);
  tx.sync.setPushState([op.opId], "sealed");
}
