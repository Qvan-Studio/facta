import { decodeHlc, isAheadOfLocal } from "../hlc.ts";
import type { DeviceId, MemoryId } from "../op/ids.ts";
import { opSigner, type Op } from "../op/types.ts";
import { opDependencies } from "../reduce/component.ts";

/*
 * The pending-queue decision: apply an incoming op now, or hold it. A held op is never passed
 * to Clock.observe (it would drag the local clock toward a skewed peer); callers re-classify
 * held ops whenever something is applied or the clock advances.
 */

export type HoldReason =
  | { readonly kind: "unknown-signer" }
  | { readonly kind: "clock-ahead"; readonly aheadMs: number } // op wallMs - local wallMs
  | { readonly kind: "missing-dependency"; readonly targetIds: readonly MemoryId[] };

export type Incoming = { readonly kind: "apply" } | { readonly kind: "hold"; readonly reason: HoldReason };

const APPLY: Incoming = { kind: "apply" };

function hold(reason: HoldReason): Incoming {
  return { kind: "hold", reason };
}

/** Precedence: unknown-signer, then clock-ahead, then missing-dependency. */
export function classifyIncoming(input: {
  readonly op: Op;
  readonly localWallMs: number;
  readonly isApplied: (id: MemoryId) => boolean; // a created version is applied
  readonly isKnownSigner: (key: DeviceId) => boolean; // called with opSigner(op)
}): Incoming {
  const { op, localWallMs, isApplied, isKnownSigner } = input;
  if (!isKnownSigner(opSigner(op))) return hold({ kind: "unknown-signer" });
  const remote = decodeHlc(op.hlc);
  if (isAheadOfLocal(remote, localWallMs)) {
    return hold({ kind: "clock-ahead", aheadMs: remote.wallMs - localWallMs });
  }
  const missing = [...new Set(opDependencies(op).filter((id) => !isApplied(id)))].sort();
  return missing.length > 0 ? hold({ kind: "missing-dependency", targetIds: missing }) : APPLY;
}
