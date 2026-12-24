import type { HoldReason } from "../sync/hold.ts";
import type { Frontier, Op } from "../op/types.ts";
import type { OpHeader } from "../op/header.ts";
import type { BodyPart } from "./transport.ts";

/*
 * The Store's sync sub-port: what app/sync must remember across restarts. Reads are async on
 * `Store.sync`; writes are synchronous on `tx.sync` inside `transact`.
 */

export type PushState = "unsealed" | "sealed" | "headers-pushed" | "complete" | "conflict";

export interface Envelope {
  readonly header: OpHeader;
  readonly structureCiphertext: Uint8Array; // kept forever
  readonly contentCiphertext: Uint8Array | null; // dropped after push completes, or absent
}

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

export interface SyncStateReads {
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
  getValue(key: string): Promise<string | undefined>;
}

export interface SyncStateWrites {
  /** Stores no content for an op whose content was dropped. */
  saveEnvelope(opId: string, envelope: Envelope): void;
  setPushState(opIds: readonly string[], state: PushState): void;
  dropContentCiphertext(opId: string): void;
  setPullFrontier(frontier: Frontier): void; // replaces it
  putPending(entry: PendingEntry): void; // upsert by opId
  removePending(opId: string): void;
  recordRejected(entry: RejectedEntry): void; // insert-or-ignore by opId
  setValue(key: string, value: string): void;
}
