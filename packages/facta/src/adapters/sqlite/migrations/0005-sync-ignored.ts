import type { Migration } from "../migrate.ts";

/* Local ops a resync found ignored because their chain was forgotten (#35). Device-local. */
const SYNC_IGNORED = `
  CREATE TABLE sync_ignored (
    op_id        TEXT    PRIMARY KEY,
    op_type      TEXT    NOT NULL,
    excerpt      TEXT    NOT NULL,
    forget_op_id TEXT    NOT NULL,
    forgotten_by TEXT    NOT NULL,
    forgotten_at TEXT    NOT NULL,
    recorded_at  INTEGER NOT NULL
  ) STRICT;`;

export const syncIgnored: Migration = {
  version: 5,
  name: "sync-ignored",
  up: (db) => db.exec(SYNC_IGNORED),
};
