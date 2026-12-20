import type { HlcString } from "../hlc.ts";
import type { DeviceId, MemoryId, OpId } from "../op/ids.ts";
import type { MemoryContent, MemorySource } from "../op/types.ts";

/*
 * The state reduceComponent returns. Types only. Every array has a documented order so two
 * replicas' states compare with toEqual; no order depends on arrival order or on Set/Map
 * iteration order.
 */

export type VersionStatus = "live" | "superseded" | "forgotten" | "expired";

export interface VersionState {
  readonly id: MemoryId; // = opId of the Remember/Revise that created it
  readonly hlc: HlcString; // of the creating op
  readonly deviceId: DeviceId; // of the creating op (blame)
  readonly createdAt: number; // structure.createdAt
  readonly source: MemorySource; // structure.source
  readonly prev: MemoryId | null; // Revise prev; null for Remember
  readonly status: VersionStatus; // 'live'/'expired' only for heads
  readonly headId: MemoryId | null; // head of its chain; null when forgotten
  readonly successorId: MemoryId | null; // next version in its chain; null for heads and forgotten
  readonly forkDemoted: boolean; // a demoted successor of a fork
  readonly content: MemoryContent | null; // null when forgotten, trimmed, or the part was dropped
  readonly trimmedBy: OpId | null; // lowest-key Trim naming it
  readonly forgottenBy: OpId | null; // lowest-key Forget whose forgotten set contains it
}

export interface ForkRecord {
  readonly winnerId: MemoryId;
  readonly demotedId: MemoryId;
}

export interface ChainState {
  readonly headId: MemoryId;
  readonly versionIds: readonly MemoryId[]; // non-forgotten versions of this chain, order-key asc
  readonly pinned: boolean;
  readonly pinOpId: OpId | null; // the winning Pin, if any
  readonly manual: boolean; // any version in the chain has source 'manual'
  readonly createdAt: number; // the head version's createdAt (keeper input)
  readonly touches: {
    readonly used: boolean; // any Touch{kind:'used'} naming a chain member
    readonly lastSurfacedAt: number | null; // max wallMs(hlc) of Touch{kind:'surfaced'}
  };
  readonly expired: boolean;
  readonly expireOpId: OpId | null; // lowest-key qualifying Expire when expired
  readonly forks: readonly ForkRecord[]; // order by the demoted version's key asc
}

export interface DroppedLink {
  readonly opId: OpId; // the Supersede
  readonly old: MemoryId;
  readonly new: MemoryId;
  readonly forgetOpId: OpId; // forgottenBy of the forgotten endpoint (old's if both)
}

export type IgnoreReason = "cycle" | "duplicate-link" | "target-forgotten" | "unknown-target";
export interface IgnoredOp {
  readonly opId: OpId;
  readonly reason: IgnoreReason;
}

export interface ForgottenConcurrent {
  readonly forgetOpId: OpId;
  readonly versionId: MemoryId;
}

export interface ComponentState {
  /** Root id = id of the version with the lowest order key in the component (forgotten ones
   *  included). Only changes when two components merge. Store.usage is keyed by it. When no op
   *  creates a version, the opId of the lowest-key Remember/Revise op. */
  readonly componentId: MemoryId;
  readonly versions: readonly VersionState[]; // every version, order-key asc
  /** Order by head's order key asc; usually exactly 1; 0 when everything is forgotten; >1 only
   *  after a Forget dropped a Supersede link. */
  readonly chains: readonly ChainState[];
  readonly droppedLinks: readonly DroppedLink[]; // order by Supersede key asc
  /** Versions a Forget removed that its author did not list (created concurrently, or a Revise
   *  of an already-forgotten chain), under the lowest-key Forget that reached them. Order by
   *  Forget key asc, then version key asc. */
  readonly forgottenConcurrent: readonly ForgottenConcurrent[];
  readonly ignored: readonly IgnoredOp[]; // order by op key asc
  /** opIds whose content part must be dropped (forgotten or trimmed versions), order-key asc. */
  readonly contentToDrop: readonly OpId[];
  readonly opIds: readonly OpId[]; // every op reduced, order-key asc
}
