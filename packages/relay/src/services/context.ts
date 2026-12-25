/* What the services work on. Routes and the server see the storage only through this. */
import type { BlobFiles } from "../storage/blob-files.ts";
import type { SqliteDriver } from "../storage/driver.ts";

export interface PushDeps {
  readonly db: SqliteDriver;
  readonly now: () => number;
  readonly maxGroupBytes: number;
}

export interface RelayContext extends PushDeps {
  readonly blobs: BlobFiles;
  readonly maxGroups: number;
  readonly maxBodyBytes: number;
  readonly createToken?: string;
}
