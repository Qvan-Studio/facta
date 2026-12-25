import type { SqliteDriver } from "../driver.ts";

export interface NewGroup {
  readonly id: string;
  readonly genesisJson: string;
  readonly recoveryKey: string;
  readonly createdAtMs: number;
}

export interface GroupRow {
  readonly genesisJson: string;
  /** The current recovery key; the genesis one is in `genesisJson`. */
  readonly recoveryKey: string;
  readonly bytesUsed: number;
}

export function insertGroup(db: SqliteDriver, group: NewGroup): void {
  db.run(
    "INSERT INTO groups (sync_group_id, genesis_json, recovery_sign_key, created_at_ms) VALUES (?, ?, ?, ?)",
    group.id,
    group.genesisJson,
    group.recoveryKey,
    group.createdAtMs,
  );
}

export function getGroup(db: SqliteDriver, id: string): GroupRow | undefined {
  return db.get<GroupRow>(
    "SELECT genesis_json AS genesisJson, recovery_sign_key AS recoveryKey, bytes_used AS bytesUsed FROM groups WHERE sync_group_id = ?",
    id,
  );
}

export function countGroups(db: SqliteDriver): number {
  return db.get<{ n: number }>("SELECT count(*) AS n FROM groups")?.n ?? 0;
}

export function setRecoveryKey(db: SqliteDriver, id: string, key: string): void {
  db.run("UPDATE groups SET recovery_sign_key = ? WHERE sync_group_id = ?", key, id);
}

export function addBytesUsed(db: SqliteDriver, id: string, delta: number): void {
  db.run("UPDATE groups SET bytes_used = bytes_used + ? WHERE sync_group_id = ?", delta, id);
}

/** The groups whose current recovery key this is. */
export function findByRecoveryKey(db: SqliteDriver, key: string, limit: number): string[] {
  return db
    .all<{ id: string }>("SELECT sync_group_id AS id FROM groups WHERE recovery_sign_key = ? ORDER BY sync_group_id LIMIT ?", key, limit)
    .map((row) => row.id);
}
