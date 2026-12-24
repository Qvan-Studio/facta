import type { BlobName } from "../blob-files.ts";
import type { SqliteDriver } from "../driver.ts";

export interface BodyRow {
  readonly state: "present" | "gone";
  readonly size: number;
}

export function getBodyRow(db: SqliteDriver, { group, opId, part }: BlobName): BodyRow | undefined {
  return db.get<BodyRow>(
    "SELECT state, size FROM bodies WHERE sync_group_id = ? AND op_id = ? AND part = ?",
    group,
    opId,
    part,
  );
}

export function insertBodyRow(db: SqliteDriver, { group, opId, part }: BlobName, row: BodyRow & { sha256: string }): void {
  db.run(
    "INSERT INTO bodies (sync_group_id, op_id, part, state, sha256, size) VALUES (?, ?, ?, ?, ?, ?)",
    group,
    opId,
    part,
    row.state,
    row.sha256,
    row.size,
  );
}

export function markBodyGone(db: SqliteDriver, { group, opId, part }: BlobName): void {
  db.run("UPDATE bodies SET state = 'gone', size = 0 WHERE sync_group_id = ? AND op_id = ? AND part = ?", group, opId, part);
}
