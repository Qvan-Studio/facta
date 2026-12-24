import type { Migration } from "../migrate.ts";

/*
 * Retention over sync (#34): relay deletes waiting to be sent, and content the relay says is gone
 * that nothing explains yet. What a Forget or Trim dropped before this schema existed is queued
 * here too, and its sealed content removed, so it is deleted like anything dropped later.
 */
const RETENTION = `
  CREATE TABLE sync_relay_delete (
    op_id        TEXT    PRIMARY KEY,
    reason_op_id TEXT    NOT NULL,
    queued_at    INTEGER NOT NULL,
    sent_at      INTEGER
  ) STRICT;
  CREATE INDEX sync_relay_delete_unsent ON sync_relay_delete (queued_at, op_id) WHERE sent_at IS NULL;
  CREATE TABLE sync_content_gone (
    op_id     TEXT    PRIMARY KEY,
    device_id TEXT    NOT NULL,
    seen_at   INTEGER NOT NULL
  ) STRICT;
  INSERT OR IGNORE INTO sync_relay_delete (op_id, reason_op_id, queued_at)
    SELECT id, coalesce(forgotten_by, trimmed_by), 0 FROM memories
    WHERE coalesce(forgotten_by, trimmed_by) IS NOT NULL;
  UPDATE sync_envelope SET content = NULL
    WHERE op_id IN (SELECT op_id FROM ops WHERE body_dropped = 1);`;

export const retention: Migration = {
  version: 4,
  name: "retention",
  up: (db) => db.exec(RETENTION),
};
