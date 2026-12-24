import type { Migration } from "../migrate.ts";

/* Sync state (#32): what has been sealed, pushed, pulled, held and rejected. Device-local. */
const SYNC = `
  CREATE TABLE sync_envelope (
    op_id     TEXT PRIMARY KEY,
    header    TEXT NOT NULL,
    structure BLOB NOT NULL,
    content   BLOB
  ) STRICT;
  CREATE TABLE sync_push_state (
    op_id TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('unsealed','sealed','headers-pushed','complete','conflict'))
  ) STRICT;
  CREATE TABLE sync_pending (
    op_id           TEXT    PRIMARY KEY,
    device_id       TEXT    NOT NULL,
    hlc             TEXT    NOT NULL,
    header          TEXT    NOT NULL,
    op              TEXT,
    env_header      TEXT,
    env_structure   BLOB,
    env_content     BLOB,
    reason          TEXT    NOT NULL,
    first_seen_at   INTEGER NOT NULL,
    next_attempt_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE sync_rejected (
    op_id     TEXT    PRIMARY KEY,
    device_id TEXT    NOT NULL,
    why       TEXT    NOT NULL,
    at        INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE sync_frontier (
    device_id TEXT PRIMARY KEY,
    hlc       TEXT NOT NULL
  ) STRICT;
  CREATE TABLE sync_kv (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;`;

export const sync: Migration = {
  version: 3,
  name: "sync",
  up: (db) => db.exec(SYNC),
};
