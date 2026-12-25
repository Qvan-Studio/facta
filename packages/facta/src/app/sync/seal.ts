import { trustFieldsFor, type OpHeader } from "../../core/op/header.ts";
import { opToParts } from "../../core/op/schemas.ts";
import type { Op } from "../../core/op/types.ts";
import type { Envelope, PartName } from "../../core/ports/index.ts";
import type { SyncDeps } from "./types.ts";

/*
 * One local op to its envelope. Sealing is random, so it happens once per op: a second sealing
 * would give other hashes than the header already signed.
 */

export function sealOp(deps: SyncDeps, op: Op): Envelope {
  const { crypto } = deps;
  const parts = opToParts(op);
  // A KeyEpoch's keys are already wrapped, and a new device needs it before it has any key.
  const clear = op.structure.type === "key-epoch/v1";
  const seal = (part: PartName, value: unknown): Uint8Array => {
    const input = { opId: op.opId, part, plaintext: new TextEncoder().encode(JSON.stringify(value)) };
    return clear ? crypto.sealClear(input) : crypto.seal(input);
  };
  const structureCiphertext = seal("structure", parts.structure);
  const contentCiphertext = seal("content", parts.content);
  const trust = trustFieldsFor(op.structure);
  const header: OpHeader = crypto.signHeader({
    v: 1,
    opId: op.opId,
    hlc: op.hlc,
    deviceId: op.deviceId,
    syncGroupId: deps.currentSyncGroupId(),
    structureHash: crypto.hash(structureCiphertext),
    contentHash: crypto.hash(contentCiphertext),
    ...trust,
    ...(trust.trustType === undefined ? {} : { signerKey: op.signerKey ?? op.deviceId }),
  });
  return { header, structureCiphertext, contentCiphertext };
}
