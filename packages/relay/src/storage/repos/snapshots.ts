import type { SqliteDriver } from "../driver.ts";
import type { SnapshotName } from "../snapshot-files.ts";

export interface SnapshotRow {
  readonly id: string;
  readonly manifestJson: string;
  readonly signature: string;
  readonly size: number;
}

export interface NewSnapshot extends SnapshotRow {
  readonly group: string;
  readonly createdAtMs: number;
}

const COLUMNS = "snapshot_id AS id, manifest_json AS manifestJson, signature, blob_size AS size";

/** Takes the next upload sequence number of its group. */
export function insertSnapshot(db: SqliteDriver, s: NewSnapshot): void {
  db.run(
    `INSERT INTO snapshots (sync_group_id, snapshot_id, manifest_json, signature, uploaded_seq, blob_size, created_at_ms)
     VALUES (?, ?, ?, ?, (SELECT coalesce(max(uploaded_seq), 0) + 1 FROM snapshots WHERE sync_group_id = ?), ?, ?)`,
    s.group,
    s.id,
    s.manifestJson,
    s.signature,
    s.group,
    s.size,
    s.createdAtMs,
  );
}

export function getSnapshot(db: SqliteDriver, { group, id }: SnapshotName): SnapshotRow | undefined {
  return db.get<SnapshotRow>(`SELECT ${COLUMNS} FROM snapshots WHERE sync_group_id = ? AND snapshot_id = ?`, group, id);
}

/** The newest upload first. */
export function listSnapshots(db: SqliteDriver, group: string): SnapshotRow[] {
  return db.all<SnapshotRow>(`SELECT ${COLUMNS} FROM snapshots WHERE sync_group_id = ? ORDER BY uploaded_seq DESC`, group);
}

export interface SnapshotSize {
  readonly id: string;
  /** What it counts against the quota: the blob and the stored manifest. */
  readonly bytes: number;
}

/** The newest upload first, without the manifests: quota checks and eviction need no more. */
export function listSnapshotSizes(db: SqliteDriver, group: string): SnapshotSize[] {
  return db.all<SnapshotSize>(
    `SELECT snapshot_id AS id, blob_size + length(CAST(manifest_json AS BLOB)) AS bytes
     FROM snapshots WHERE sync_group_id = ? ORDER BY uploaded_seq DESC`,
    group,
  );
}

export function deleteSnapshot(db: SqliteDriver, { group, id }: SnapshotName): void {
  db.run("DELETE FROM snapshots WHERE sync_group_id = ? AND snapshot_id = ?", group, id);
}
