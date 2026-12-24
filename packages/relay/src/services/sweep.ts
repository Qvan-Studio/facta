/* Run at startup: removes what a crash left behind (temp files, and files without a present row). */
import type { BlobFiles } from "../storage/blob-files.ts";
import type { SqliteDriver } from "../storage/driver.ts";
import { getBodyRow } from "../storage/repos/bodies.ts";

export async function sweep(db: SqliteDriver, blobs: BlobFiles): Promise<void> {
  await blobs.clearTemp();
  for (const name of await blobs.list()) {
    if (getBodyRow(db, name)?.state !== "present") await blobs.remove(name);
  }
}
