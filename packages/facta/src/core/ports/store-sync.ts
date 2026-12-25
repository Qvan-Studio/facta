import type { HoldReason } from "../sync/hold.ts";
import type { Frontier, Op } from "../op/types.ts";
import type { OpHeader } from "../op/header.ts";
import type { Envelope } from "./envelope.ts";
import type { SnapshotStateReads, SnapshotStateWrites } from "./store-snapshot.ts";
import type { BodyPart } from "./transport.ts";

/*
 * The Store's sync sub-port: what app/sync must remember across restarts. Reads are async on
 * `Store.sync`; writes are synchronous on `tx.sync` inside `transact`.
 */

export type { Envelope } from "./envelope.ts";

export type PushState = "unsealed" | "sealed" | "headers-pushed" | "complete" | "conflict";


export interface OutboxEntry {
  readonly opId: string;
  readonly op: Op;
  readonly state: PushState;
  readonly envelope: Envelope | null;
}

export type SyncHoldReason =
  | HoldReason
  | { readonly kind: "unknown-epoch"; readonly epochId: string }
  | { readonly kind: "unsupported-type"; readonly type: string }
  | {
      readonly kind: "awaiting-body";
      readonly part: BodyPart;
      readonly attempts: number;
      readonly lastError?: "missing" | "hash-mismatch" | "gone";
    };

export interface PendingEntry {
  readonly opId: string;
  readonly deviceId: string;
  readonly header: OpHeader;
  readonly op: Op | null; // set once bodies were fetched, opened and parsed
  readonly envelope: Envelope | null;
  readonly reason: SyncHoldReason;
  readonly firstSeenAt: number; // local wall ms
  readonly nextAttemptAt: number; // local wall ms
}

export interface RejectedEntry {
  readonly opId: string;
  readonly deviceId: string;
  readonly why: "bad-signature" | "wrong-group" | "invalid-part" | "trust-fields" | "conflict";
  readonly at: number;
}

/** Content a relay said was deleted when this device had never held it. */
export interface ContentGoneEntry {
  readonly opId: string;
  readonly deviceId: string; // the op's author
  readonly seenAt: number; // local wall ms
}

export interface SyncStateReads extends SnapshotStateReads {
  envelope(opId: string): Promise<Envelope | undefined>;
  /** Ops authored by `localDeviceId` still to be sent: push state neither `complete` nor
   *  `conflict`, order-key ascending. An op with no push-state row is `unsealed`. */
  outbox(localDeviceId: string, limit: number): Promise<readonly OutboxEntry[]>;
  outboxCount(localDeviceId: string): Promise<number>;
  pullFrontier(): Promise<Frontier>;
  /** Held ops, by order key of their header. */
  pending(): Promise<readonly PendingEntry[]>;
  /** Newest first. */
  rejected(limit: number): Promise<readonly RejectedEntry[]>;
  rejectedCount(): Promise<number>;
  /** Those of `opIds` that were rejected. */
  rejectedAmong(opIds: readonly string[]): Promise<readonly string[]>;
  getValue(key: string): Promise<string | undefined>;
  /**
   * Queued relay deletes that may be sent now, oldest first: the relay has the deleted op's header
   * (`headers-pushed` or `complete`) and all of the justifying op (`complete`). An op received
   * from the relay is `complete` from the start, so it counts. `skip` passes over that many of the
   * oldest, for a caller that is holding them back.
   */
  relayDeletesReady(limit: number, skip?: number): Promise<readonly string[]>;
  /** Every queued delete not sent yet, ready or not. */
  relayDeletesQueued(): Promise<number>;
  contentGone(): Promise<readonly ContentGoneEntry[]>; // oldest first
}

/** The reads a delete must make inside its own transaction; each as in `SyncStateReads`. */
export interface SyncStateTxReads {
  pending(): readonly PendingEntry[];
  getValue(key: string): string | undefined;
}

export interface SyncStateWrites extends SnapshotStateWrites {
  /** Stores no content for an op whose content was dropped. */
  saveEnvelope(opId: string, envelope: Envelope): void;
  setPushState(opIds: readonly string[], state: PushState): void;
  dropContentCiphertext(opId: string): void;
  setPullFrontier(frontier: Frontier): void; // replaces it
  putPending(entry: PendingEntry): void; // upsert by opId
  removePending(opId: string): void;
  recordRejected(entry: RejectedEntry): void; // insert-or-ignore by opId
  setValue(key: string, value: string): void;
  /** One row per opId. Until it is sent, it takes the latest reason: that one must be on the relay. */
  queueRelayDelete(opId: string, reasonOpId: string): void;
  markRelayDeleted(opIds: readonly string[]): void;
  recordContentGone(opId: string, deviceId: string, seenAt: number): void; // insert-or-ignore
  clearContentGone(opIds: readonly string[]): void;
}
