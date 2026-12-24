/* Opens the data directory: the database and the body files, swept of what a crash left behind. */
import { ensurePrivateDir, openBlobFiles, type BlobFiles } from "../storage/blob-files.ts";
import type { SqliteDriver } from "../storage/driver.ts";
import { openRelayDatabase } from "../storage/schema.ts";
import { sweep } from "./sweep.ts";

export async function openStore(dataDir: string, now: () => number): Promise<{ db: SqliteDriver; blobs: BlobFiles }> {
  await ensurePrivateDir(dataDir);
  const db = openRelayDatabase(dataDir, now);
  try {
    const blobs = await openBlobFiles(dataDir);
    await sweep(db, blobs);
    return { db, blobs };
  } catch (error) {
    db.close();
    throw error;
  }
}
