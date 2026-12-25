import { decodeHlc, type HlcString } from "../core/hlc.ts";
import type { DeviceId, MemoryId, OpId } from "../core/op/ids.ts";
import { isMemoryOp, type Op, type OpType } from "../core/op/types.ts";
import type { Store } from "../core/ports/index.ts";

export interface BlameOp {
  readonly opId: OpId;
  readonly opType: OpType;
  readonly at: string; // ISO 8601, the HLC's wall time
  readonly hlc: HlcString;
  readonly deviceId: DeviceId;
  readonly isThisDevice: boolean;
  readonly agent: string | null;
  readonly sessionId: string | null;
  readonly targetVersionId: MemoryId | null; // the version the op acts on; null for a Remember
  readonly contentRemoved: boolean; // a Remember or Revise whose content was dropped
}

function targetOf(op: Op): MemoryId | null {
  const s = op.structure;
  switch (s.type) {
    case "revise/v1":
      return s.prev;
    case "supersede/v1":
      return s.old;
    case "forget/v1":
      return s.target;
    case "pin/v1":
    case "touch/v1":
    case "expire/v1":
      return s.chain;
    case "trim/v1":
      return s.version;
    default:
      return null;
  }
}

/** Every op of the memory's component, order-key ascending: who did what, when. Null for an unknown id. */
export async function blame(
  deps: { readonly store: Store; readonly deviceId: DeviceId },
  memoryId: MemoryId,
): Promise<readonly BlameOp[] | null> {
  const ops = await deps.store.ops.forComponent(memoryId);
  if (ops.length === 0) return null;
  return ops.map((op) => ({
    opId: op.opId,
    opType: op.structure.type,
    at: new Date(decodeHlc(op.hlc).wallMs).toISOString(),
    hlc: op.hlc,
    deviceId: op.deviceId,
    isThisDevice: op.deviceId === deps.deviceId,
    agent: op.content?.origin?.agent ?? null,
    sessionId: op.content?.origin?.sessionId ?? null,
    targetVersionId: targetOf(op),
    contentRemoved: isMemoryOp(op) && op.content === null,
  }));
}
