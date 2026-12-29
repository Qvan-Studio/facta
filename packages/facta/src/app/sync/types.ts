import type { OpId } from "../../core/op/ids.ts";
import type { OpHeader } from "../../core/op/header.ts";
import type { Op, OpType } from "../../core/op/types.ts";
import type {
  Clock,
  Crypto,
  Envelope,
  RejectedEntry,
  Store,
  SyncHoldReason,
  Transport,
} from "../../core/ports/index.ts";
import type { SnapshotLogEvent } from "../snapshot/types.ts";

/*
 * What the sync service needs and returns. Nothing here may carry memory text into a log.
 * `gone` on an outcome: the relay said just now that the content was deleted. An envelope without
 * content does not say that by itself: a snapshot brings no content for a version that is no head.
 */

export interface SyncLogEvent {
  readonly event:
    | "rejected"
    | "held"
    | "push-conflict"
    | "push-skipped"
    | "upload-gone"
    | "bad-epoch-key"
    | "bad-device-key"
    | "rekeyed"
    | "rekey-skipped"
    | "epoch-key-kept"
    | SnapshotLogEvent["event"];
  readonly opId?: OpId;
  readonly deviceId?: string;
  readonly why?: string; // a code: a reject reason, a hold kind
}

export interface SyncDeps {
  readonly store: Store;
  readonly transport: Transport;
  /** The relay `transport` speaks to. */
  readonly relayOrigin: string;
  readonly crypto: Crypto;
  readonly clock: Clock;
  readonly localDeviceId: string;
  /** Read at every push and pull, never cached: #36's join adopts another group's id. */
  readonly currentSyncGroupId: () => string;
  /** Whether a join is not checked yet, which holds the automatic re-key back. Absent means no. */
  readonly joinPending?: () => boolean | Promise<boolean>;
  /** The embed-queue notification local writes already use. */
  readonly afterCommit: () => void;
  readonly log: (event: SyncLogEvent) => void;
}

export interface PreviewEntry {
  readonly deviceId: string;
  readonly opType: OpType;
  readonly scope: string | null;
  readonly excerpt: string | null; // memory text: for the user's terminal, never for a log
  readonly hlc: string;
}

export interface PullSummary {
  readonly applied: number;
  readonly held: number;
  readonly rejected: number;
  readonly released: number; // held earlier and applied now
  readonly preview?: readonly PreviewEntry[]; // dry run only
}

export interface PushSummary {
  readonly pushed: number;
  readonly conflicts: number;
}

export interface SyncSummary extends PushSummary, Omit<PullSummary, "preview"> {}

export interface RegisterOptions {
  /** For a relay that asks for one before it creates the group. Used for this call and not kept. */
  readonly createToken?: string | undefined;
}

export interface SyncService {
  registerGroup(options?: RegisterOptions): Promise<"registered" | "already-registered">;
  push(): Promise<PushSummary>;
  pull(opts?: { readonly dryRun?: boolean }): Promise<PullSummary>;
  /** `resync`: take the best snapshot first, whatever this replica holds. */
  syncOnce(opts?: { readonly resync?: boolean }): Promise<SyncSummary>;
}

/** What became of one header. `reason`, `why`: codes only. */
export type Outcome =
  | { readonly kind: "skip"; readonly header: OpHeader; readonly verified: boolean }
  | { readonly kind: "apply"; readonly header: OpHeader; readonly op: Op; readonly envelope: Envelope; readonly gone?: true }
  | {
      readonly kind: "hold";
      readonly header: OpHeader;
      readonly reason: SyncHoldReason;
      readonly op: Op | null;
      readonly envelope: Envelope | null;
      readonly gone?: true;
    }
  | {
      readonly kind: "reject";
      readonly header: OpHeader;
      readonly why: RejectedEntry["why"];
      /** True only once a trusted signer that may write under this device id signed the header. */
      readonly verified: boolean;
    };

/** What a header's bodies turned into, before the hold rules are applied. */
export type Opened =
  | { readonly kind: "opened"; readonly header: OpHeader; readonly op: Op; readonly envelope: Envelope; readonly gone?: true }
  | Extract<Outcome, { kind: "hold" | "reject" }>;
