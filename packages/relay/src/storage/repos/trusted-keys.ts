import type { SqliteDriver } from "../driver.ts";

export function listTrustedKeys(db: SqliteDriver, group: string): string[] {
  return db.all<{ key: string }>("SELECT key FROM trusted_keys WHERE sync_group_id = ? ORDER BY key", group).map((row) => row.key);
}

/** Call inside a transaction. */
export function replaceTrustedKeys(db: SqliteDriver, group: string, keys: readonly string[]): void {
  db.run("DELETE FROM trusted_keys WHERE sync_group_id = ?", group);
  for (const key of keys) db.run("INSERT INTO trusted_keys (sync_group_id, key) VALUES (?, ?)", group, key);
}
