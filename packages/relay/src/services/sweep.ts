/* Run at startup: removes what a crash left behind (temp files, body files without a present
 * row and snapshot files without a row). */
import type { BlobFiles } from "../storage/blob-files.ts";
import type { SqliteDriver } from "../storage/driver.ts";
import { getBodyRow } from "../storage/repos/bodies.ts";
import { getSnapshot } from "../storage/repos/snapshots.ts";
import type { SnapshotFiles } from "../storage/snapshot-files.ts";

export async function sweep(db: SqliteDriver, blobs: BlobFiles, snapshots: SnapshotFiles): Promise<void> {
  await blobs.clearTemp();
  for (const name of await blobs.list()) {
    if (getBodyRow(db, name)?.state !== "present") await blobs.remove(name);
  }
  for (const name of await snapshots.list()) {
    if (getSnapshot(db, name) === undefined) snapshots.remove(name);
  }
}
