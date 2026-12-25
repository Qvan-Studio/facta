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

/* What the sync service needs and returns. Nothing here may carry memory text into a log. */

export interface SyncLogEvent {
  readonly event: "rejected" | "held" | "push-conflict" | "push-skipped" | "upload-gone";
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

export interface SyncService {
  registerGroup(): Promise<"registered" | "already-registered">;
  push(): Promise<PushSummary>;
  pull(opts?: { readonly dryRun?: boolean }): Promise<PullSummary>;
  syncOnce(): Promise<SyncSummary>;
}

/** What became of one header. `reason`, `why`: codes only. */
export type Outcome =
  | { readonly kind: "skip"; readonly header: OpHeader; readonly verified: boolean }
  | { readonly kind: "apply"; readonly header: OpHeader; readonly op: Op; readonly envelope: Envelope }
  | {
      readonly kind: "hold";
      readonly header: OpHeader;
      readonly reason: SyncHoldReason;
      readonly op: Op | null;
      readonly envelope: Envelope | null;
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
  | { readonly kind: "opened"; readonly header: OpHeader; readonly op: Op; readonly envelope: Envelope }
  | Extract<Outcome, { kind: "hold" | "reject" }>;
