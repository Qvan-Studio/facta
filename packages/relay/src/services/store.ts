/* Opens the data directory: the database, the body files and the snapshot files, swept of what a crash left behind. */
import { ensurePrivateDir, openBlobFiles, type BlobFiles } from "../storage/blob-files.ts";
import type { SqliteDriver } from "../storage/driver.ts";
import { openRelayDatabase } from "../storage/schema.ts";
import { openSnapshotFiles, type SnapshotFiles } from "../storage/snapshot-files.ts";
import { sweep } from "./sweep.ts";

export interface Store {
  readonly db: SqliteDriver;
  readonly blobs: BlobFiles;
  readonly snapshots: SnapshotFiles;
}

export async function openStore(dataDir: string, now: () => number): Promise<Store> {
  await ensurePrivateDir(dataDir);
  const db = openRelayDatabase(dataDir, now);
  try {
    const blobs = await openBlobFiles(dataDir);
    const snapshots = await openSnapshotFiles(dataDir);
    await sweep(db, blobs, snapshots);
    return { db, blobs, snapshots };
  } catch (error) {
    db.close();
    throw error;
  }
}
