import { z } from "zod";
import { deviceId, signature, syncGroupId, uuidV7 } from "../schemas/primitives.ts";

/*
 * The relay needs only these fields of an uploaded snapshot blob, so the view is loose. The full
 * SnapshotManifest, blob format and signing bytes are in src/snapshot.ts.
 */
export const SnapshotUploadHeadSchema = z.looseObject({
  manifest: z.looseObject({ v: z.literal(1), snapshotId: uuidV7, syncGroupId, producerDeviceId: deviceId }),
  signature,
});
export type SnapshotUploadHead = z.infer<typeof SnapshotUploadHeadSchema>;

export const MAX_LATEST_SNAPSHOTS = 2;

/** Newest first. `manifest` stays open here: a client checks each entry with SnapshotManifestSchema. */
export const LatestSnapshotsResponseSchema = z.strictObject({
  snapshots: z
    .array(
      z.strictObject({
        id: uuidV7,
        manifest: z.record(z.string(), z.unknown()),
        signature,
        size: z.number().int().nonnegative(),
      }),
    )
    .max(MAX_LATEST_SNAPSHOTS),
});
export type LatestSnapshotsResponse = z.infer<typeof LatestSnapshotsResponseSchema>;
