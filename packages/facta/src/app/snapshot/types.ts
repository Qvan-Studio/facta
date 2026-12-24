import type { SnapshotManifest } from "@qvan-studio/facta-protocol";
import type { OpHeader } from "../../core/op/header.ts";
import type { Clock, Crypto, Envelope, Store, Transport } from "../../core/ports/index.ts";

/* What the snapshot service needs and returns. Nothing here may carry memory text into a log. */

/** One verified header on its way into the replica: with its parts, or still waiting for content. */
export type Fetched =
  | { readonly header: OpHeader; readonly envelope: Envelope; readonly gone?: true } // as in app/sync
  | { readonly header: OpHeader; readonly awaiting: "missing" | "hash-mismatch" };

export interface SnapshotLogEvent {
  readonly event: "snapshot-produced" | "snapshot-rejected" | "snapshot-skipped" | "snapshot-applied";
  readonly why?: string; // a code
}

export interface SnapshotDeps {
  readonly store: Store;
  readonly transport: Transport;
  readonly crypto: Crypto;
  readonly clock: Clock;
  readonly localDeviceId: string;
  readonly currentSyncGroupId: () => string;
  /**
   * Opens, classifies and commits one batch, in the order given: app/sync's own rules, passed in
   * because app/snapshot never imports app/sync.
   */
  readonly intake: (batch: readonly Fetched[]) => Promise<void>;
  readonly log: (event: SnapshotLogEvent) => void;
}

export type SnapshotRejection =
  | "schema"
  | "wrong-group"
  | "header-count"
  | "order"
  | "producer-untrusted"
  | "manifest-signature"
  | "merkle-root"
  | "frontier"
  | "header-signature"
  | "structure-hash"
  | "heads-hash"
  | "heads-section"
  | "head-reference"
  | "unknown-epoch" // sealed with a key this device has not got (yet)
  | "key-failure" // this device could not read its own keys
  | "unavailable" // the relay would not hand it over
  | "incomplete"; // cut off while it was being applied

/** What became of a listed snapshot: kept by listed id while the relay lists it. */
export type Handled = "applied" | "produced" | SnapshotRejection;

/** Why the last attempt took no snapshot, for `facta status`. */
export interface Rejection {
  readonly why: SnapshotRejection;
  readonly at: number;
  /** The listed id; null when the relay would not even list. */
  readonly id: string | null;
  /** When the relay was last asked whether it still lists it. */
  readonly checkedAt: number;
}

/** A bootstrap to be tried again on a later cycle. */
export interface PendingBootstrap {
  readonly forced: boolean;
  /** Tries in a row that stored nothing. */
  readonly attempts: number;
}

/** A snapshot that passed every check. */
export interface VerifiedSnapshot {
  readonly manifest: SnapshotManifest;
  /** Order-key ascending. */
  readonly entries: readonly { readonly header: OpHeader; readonly structure: Uint8Array }[];
  /** The opIds whose content is to be fetched. */
  readonly heads: ReadonlySet<string>;
}

export interface LastSeenSnapshot {
  readonly id: string;
  readonly headerCount: number;
  readonly createdWallMs: number;
}

/** The `sync_kv` keys of the snapshot service. */
export const KEYS = {
  lastSeen: "snapshot.lastSeen",
  nextProduceAt: "snapshot.nextProduceAt",
  lastProducedAt: "snapshot.lastProducedAt",
  /** Why the last snapshot this device was due to make could not be built: a code. */
  lastProduceError: "snapshot.lastProduceError",
  /** Uploads in a row that began and did not finish. */
  uploadFailures: "snapshot.uploadFailures",
  /** Head opIds a bootstrap stored without content, for app/sync's backfill to fetch. */
  deferredContent: "snapshot.deferredContent",
  handled: "snapshot.handled",
  lastBootstrapAt: "snapshot.lastBootstrapAt",
  lastRejection: "snapshot.lastRejection",
  applying: "snapshot.applying",
  lastPullAt: "sync.lastPullAt",
  resyncCandidates: "snapshot.resyncCandidates",
  seenIgnored: "seenIgnored",
} as const;
