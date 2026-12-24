import { z } from "zod";

/*
 * What `facta status --json` says about sync, and the socket's `sync.status` result. #38 compares
 * it across two replicas. Later work adds fields; nothing is renamed. It lives in core because
 * both `ipc` and `app` validate with it.
 */

const count = z.number().int().nonnegative();
const time = z.iso.datetime();

export const syncStateSchema = z.enum(["idle", "syncing", "offline", "rate-limited", "over-quota", "error", "off"]);

const retentionSchema = z.strictObject({
  lastPruneAt: time.nullable(),
  /** No pull reached the end of the log in the last 24 hours, so prune deletes and expires nothing. */
  pruneWaitsForPull: z.boolean(),
  /** Dropped content parts not yet deleted on the relay. */
  queuedRelayDeletes: count,
  /** Content the relay deleted that no Forget, Trim or Expire has explained for 7 days. */
  contentGone: z.array(z.strictObject({ opId: z.string(), deviceId: z.string(), seenAt: z.number().int() })),
  /** Ops that cannot be applied because the relay says their structure is gone. */
  lostStructures: z.array(z.strictObject({ opId: z.string(), deviceId: z.string(), since: time })),
  totals: z.strictObject({ contentGone: count, lostStructures: count }),
});
export type RetentionStatus = z.infer<typeof retentionSchema>;

export const syncStatusSchema = z.strictObject({
  mode: z.enum(["auto", "manual", "off"]),
  relayUrl: z.string().nullable(),
  state: syncStateSchema,
  lastPushAt: time.nullable(),
  lastPullAt: time.nullable(),
  nextAttemptAt: time.nullable(),
  lastError: z.string().nullable(),
  /** Set while a `facta join` still waits for its check: how to go on. */
  notice: z.string().optional(),
  /** Per device: the highest HLC of the applied ops, this device included. */
  frontier: z.record(z.string(), z.string()),
  outbound: z.strictObject({
    count,
    items: z.array(z.strictObject({ opId: z.string(), type: z.string(), scope: z.string().nullable(), excerpt: z.string(), at: time })),
  }),
  inbound: z.strictObject({ awaitingBody: count }),
  held: z.array(
    z.strictObject({
      opId: z.string(),
      deviceId: z.string(),
      deviceName: z.string(),
      reason: z.enum(["unknown-signer", "clock-ahead", "missing-dependency", "unknown-epoch", "unsupported-type", "awaiting-body"]),
      clockOffsetMs: z.number().int().nullable(),
      since: time,
    }),
  ),
  rejected: z.array(
    z.strictObject({
      opId: z.string(),
      deviceId: z.string(),
      why: z.enum(["bad-signature", "wrong-group", "invalid-part", "trust-fields", "conflict"]),
      at: z.number().int(),
    }),
  ),
  forks: z.array(z.strictObject({ componentId: z.string(), winnerId: z.string(), demotedId: z.string(), seen: z.boolean() })),
  droppedVersions: z.array(z.strictObject({ versionId: z.string(), forgetOpId: z.string(), forgottenBy: z.string(), at: time })),
  indexingBacklog: count,
  /** Local ops a resync found ignored, because their chain was forgotten in the gap. */
  ignoredAfterResync: z.array(
    z.strictObject({ opId: z.string(), type: z.string(), excerpt: z.string(), forgottenBy: z.string(), at: time, seen: z.boolean() }),
  ),
  snapshot: z.strictObject({
    lastSeenId: z.string().nullable(),
    lastProducedAt: time.nullable(),
    lastBootstrapAt: time.nullable(),
    /** Why the last attempt took no snapshot, and when; null once one was taken or it is moot. */
    lastRejection: z.string().nullable(),
    lastRejectedAt: time.nullable(),
    /** Why this device could not build the snapshot it was due to make, as a code. */
    lastProduceError: z.string().nullable(),
  }),
  /** How many there are: the lists above are capped. */
  totals: z.strictObject({ held: count, rejected: count, forks: count, droppedVersions: count, ignoredAfterResync: count }),
  retention: retentionSchema,
});
export type SyncStatus = z.infer<typeof syncStatusSchema>;

export const headsSchema = z.strictObject({ count, digest: z.string().regex(/^[0-9a-f]{64}$/) });
export type Heads = z.infer<typeof headsSchema>;

/** The sync part of `facta status --json`; the rest of that object is the CLI's. */
export const statusJsonSchema = z.looseObject({ sync: syncStatusSchema, heads: headsSchema });
export type StatusJson = z.infer<typeof statusJsonSchema>;
