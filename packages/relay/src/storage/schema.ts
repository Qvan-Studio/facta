/* The relay's schema: an ordered list of migrations, applied once each and recorded in schema_version. */
import { chmodSync, closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { openDriver, transaction, type SqliteDriver } from "./driver.ts";

const DATABASE_FILE = "relay.db";

/* bytes_used counts stored header JSON, present body files, and snapshot files with their manifests. Headers are append-only, and a
 * structure part can never be removed or marked gone, whatever the code above this does. */
const INITIAL = `
  CREATE TABLE groups (
    sync_group_id TEXT PRIMARY KEY, genesis_json TEXT NOT NULL, recovery_sign_key TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL, bytes_used INTEGER NOT NULL DEFAULT 0) STRICT;
  CREATE INDEX groups_by_recovery ON groups(recovery_sign_key);
  CREATE TABLE headers (
    sync_group_id TEXT NOT NULL REFERENCES groups, op_id TEXT NOT NULL, device_id TEXT NOT NULL,
    hlc TEXT NOT NULL, trust_type TEXT, structure_reserve INTEGER NOT NULL DEFAULT 0 CHECK (structure_reserve IN (0, 1)),
    header_json TEXT NOT NULL, received_at_ms INTEGER NOT NULL,
    PRIMARY KEY (sync_group_id, op_id)) STRICT;
  CREATE UNIQUE INDEX headers_by_device ON headers(sync_group_id, device_id, hlc);
  CREATE TRIGGER headers_no_update BEFORE UPDATE ON headers BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER headers_no_delete BEFORE DELETE ON headers BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TABLE trusted_keys (sync_group_id TEXT NOT NULL REFERENCES groups, key TEXT NOT NULL,
    PRIMARY KEY (sync_group_id, key)) STRICT;
  CREATE TABLE bodies (
    sync_group_id TEXT NOT NULL, op_id TEXT NOT NULL,
    part TEXT NOT NULL CHECK (part IN ('structure','content')),
    state TEXT NOT NULL CHECK (state IN ('present','gone')),
    sha256 TEXT NOT NULL, size INTEGER NOT NULL,
    PRIMARY KEY (sync_group_id, op_id, part)) STRICT;
  CREATE TRIGGER structure_kept BEFORE UPDATE OF state ON bodies
    WHEN NEW.part = 'structure' AND NEW.state = 'gone'
    BEGIN SELECT RAISE(ABORT, 'structure parts are kept forever'); END;
  CREATE TRIGGER structure_not_born_gone BEFORE INSERT ON bodies
    WHEN NEW.part = 'structure' AND NEW.state = 'gone'
    BEGIN SELECT RAISE(ABORT, 'structure parts are kept forever'); END;
  CREATE TRIGGER structure_not_removed BEFORE DELETE ON bodies
    WHEN OLD.part = 'structure'
    BEGIN SELECT RAISE(ABORT, 'structure parts are kept forever'); END;
  CREATE TABLE nonces (signer_key TEXT NOT NULL, nonce TEXT NOT NULL, expires_at_ms INTEGER NOT NULL,
    PRIMARY KEY (signer_key, nonce)) STRICT;
  CREATE INDEX nonces_by_expiry ON nonces(expires_at_ms);
`;

/* The blob's bytes are a file; the manifest and signature are kept for listings. */
const SNAPSHOTS = `
  CREATE TABLE snapshots (
    sync_group_id TEXT NOT NULL REFERENCES groups, snapshot_id TEXT NOT NULL,
    manifest_json TEXT NOT NULL, signature TEXT NOT NULL, uploaded_seq INTEGER NOT NULL,
    blob_size INTEGER NOT NULL, created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (sync_group_id, snapshot_id)) STRICT;
`;

/** Position + 1 is the version. Append only. */
const MIGRATIONS: readonly string[] = [INITIAL, SNAPSHOTS];

function migrate(db: SqliteDriver, now: () => number): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at_ms INTEGER NOT NULL DEFAULT 0) STRICT",
  );
  const version = db.get<{ v: number | null }>("SELECT max(version) AS v FROM schema_version")?.v ?? 0;
  if (version > MIGRATIONS.length) {
    throw new Error(`The relay database was written by a newer version (schema ${version}); upgrade facta relay.`);
  }
  MIGRATIONS.slice(version).forEach((sql, i) => {
    transaction(db, () => {
      db.exec(sql);
      db.run("INSERT INTO schema_version (version, applied_at_ms) VALUES (?, ?)", version + i + 1, now());
    });
  });
}

/** Opens `<dataDir>/relay.db`, mode 0600 (the WAL and SHM files take the same), and migrates it. */
export function openRelayDatabase(dataDir: string, now: () => number): SqliteDriver {
  const path = join(dataDir, DATABASE_FILE);
  closeSync(openSync(path, "a", 0o600));
  if (process.platform !== "win32") chmodSync(path, 0o600);
  const db = openDriver(path);
  try {
    migrate(db, now);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
