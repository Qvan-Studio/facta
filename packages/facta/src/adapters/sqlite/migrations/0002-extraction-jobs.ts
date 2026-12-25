import type { Migration } from "../migrate.ts";

/* Transcript extraction jobs (#24): device-local, never synced. A row holds a path, never text. */
const EXTRACTION_JOBS = `
  CREATE TABLE extraction_jobs (
    id              TEXT    PRIMARY KEY,
    session_id      TEXT    NOT NULL UNIQUE,
    transcript_path TEXT    NOT NULL,
    repo_scope      TEXT    NOT NULL,
    repo_root       TEXT    NOT NULL,
    state           TEXT    NOT NULL CHECK (state IN ('queued','running','done','failed')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    entries_done    INTEGER NOT NULL DEFAULT 0,
    enqueued_at     INTEGER NOT NULL,
    next_attempt_at INTEGER NOT NULL,
    finished_at     INTEGER,
    last_error_code TEXT,
    skip_reason     TEXT,
    facts_saved     INTEGER NOT NULL DEFAULT 0,
    interruptions   INTEGER NOT NULL DEFAULT 0,
    rerun_at        INTEGER
  ) STRICT;
  CREATE INDEX extraction_jobs_claim ON extraction_jobs (state, next_attempt_at);
  CREATE INDEX extraction_jobs_finished ON extraction_jobs (finished_at);`;

export const extractionJobs: Migration = {
  version: 2,
  name: "extraction-jobs",
  up: (db) => db.exec(EXTRACTION_JOBS),
};
