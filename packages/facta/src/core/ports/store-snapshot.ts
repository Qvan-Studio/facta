import type { Op, OpType } from "../op/types.ts";
import type { Envelope } from "./envelope.ts";

/*
 * What snapshots and resync (app/snapshot) read and record, as part of the Store's sync sub-port.
 */

/** An applied op that the relay has, with what was sent or received for it. */
export interface AppliedEnvelope {
  readonly op: Op;
  readonly envelope: Envelope;
}

export interface SnapshotStats {
  readonly count: number; // applied ops that are on the relay
  readonly firstHlc: string | null; // lowest HLC of any op; null with none
}

/** A local op that a resync found the reducer ignores, because its chain was forgotten. */
export interface IgnoredAfterResync {
  readonly opId: string;
  readonly opType: OpType;
  readonly excerpt: string; // memory text as the op held it before the resync: never for a log
  readonly forgetOpId: string;
  readonly forgottenBy: string; // the Forget's deviceId
  readonly forgottenAt: string; // the Forget's hlc
  readonly recordedAt: number; // local wall ms
}

export interface SnapshotStateReads {
  /** Applied ops with push state `complete` (received, or sent whole), order-key ascending, after
   *  `after` when given. Held ops are never among them. */
  snapshotEnvelopes(after: Pick<Op, "hlc" | "deviceId" | "opId"> | null, limit: number): Promise<readonly AppliedEnvelope[]>;
  snapshotStats(): Promise<SnapshotStats>;
  /** Whether another device authored an applied op that is not a device-trust op. */
  hasForeignOps(localDeviceId: string): Promise<boolean>;
  /** Newest first. */
  ignoredAfterResync(limit: number): Promise<readonly IgnoredAfterResync[]>;
  ignoredAfterResyncCount(): Promise<number>;
}

export interface SnapshotStateWrites {
  recordIgnoredAfterResync(entry: IgnoredAfterResync): void; // insert-or-ignore by opId
}
