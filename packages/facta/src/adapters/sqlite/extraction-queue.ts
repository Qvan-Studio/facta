import type { ExtractionJob, ExtractionQueue } from "../../core/ports/index.ts";
import type { SqliteDriver } from "./driver.ts";
import { openNodeDriver } from "./driver-node.ts";
import { migrate } from "./migrate.ts";
import { MIGRATIONS } from "./migrations/index.ts";
import { applyConnectionPragmas } from "./pragmas.ts";
import { createWriteLock, type WriteLock } from "./write-lock.ts";
import { writeTx } from "./write-tx.ts";

/*
 * The ExtractionQueue over `extraction_jobs`, on its own connection to the database file. Every
 * write is one synchronous transaction, so it never overlaps a Store transaction of this process.
 */

interface JobRow {
  readonly id: string;
  readonly session_id: string;
  readonly transcript_path: string;
  readonly repo_scope: ExtractionJob["repoScope"];
  readonly repo_root: string;
  readonly state: ExtractionJob["state"];
  readonly attempts: number;
  readonly entries_done: number;
  readonly enqueued_at: number;
  readonly next_attempt_at: number;
  readonly finished_at: number | null;
  readonly last_error_code: string | null;
  readonly skip_reason: ExtractionJob["skipReason"];
  readonly facts_saved: number;
}

const toJob = (row: JobRow): ExtractionJob => ({
  id: row.id,
  sessionId: row.session_id,
  transcriptPath: row.transcript_path,
  repoScope: row.repo_scope,
  repoRoot: row.repo_root,
  state: row.state,
  attempts: row.attempts,
  entriesDone: row.entries_done,
  enqueuedAt: row.enqueued_at,
  nextAttemptAt: row.next_attempt_at,
  finishedAt: row.finished_at,
  lastErrorCode: row.last_error_code,
  skipReason: row.skip_reason,
  factsSaved: row.facts_saved,
});

// A queued row only moves and takes the new target; a done or failed row also starts over.
const UPSERT = `
  INSERT INTO extraction_jobs
    (id, session_id, transcript_path, repo_scope, repo_root, state, enqueued_at, next_attempt_at)
  VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)
  ON CONFLICT (session_id) DO UPDATE SET
    transcript_path = excluded.transcript_path,
    repo_scope = excluded.repo_scope,
    repo_root = excluded.repo_root,
    next_attempt_at = excluded.next_attempt_at,
    state = 'queued',
    attempts = CASE state WHEN 'queued' THEN attempts ELSE 0 END,
    enqueued_at = CASE state WHEN 'queued' THEN enqueued_at ELSE excluded.enqueued_at END,
    facts_saved = CASE state WHEN 'queued' THEN facts_saved ELSE 0 END,
    finished_at = NULL,
    skip_reason = NULL
  WHERE state <> 'running'`;

const CLAIM = `
  UPDATE extraction_jobs SET state = 'running', attempts = attempts + 1
  WHERE id = (SELECT id FROM extraction_jobs WHERE state = 'queued' AND next_attempt_at <= ?
              ORDER BY enqueued_at, id LIMIT 1)
  RETURNING *`;

const COMPLETE = `
  UPDATE extraction_jobs SET state = 'done', entries_done = ?, facts_saved = ?, skip_reason = ?,
    finished_at = ?, last_error_code = NULL
  WHERE id = ? AND state = 'running'`;

const FAIL = `
  UPDATE extraction_jobs SET state = 'failed', finished_at = ?, last_error_code = ?
  WHERE id = ? AND state = 'running'`;

const RETRY = `
  UPDATE extraction_jobs SET state = 'queued', next_attempt_at = ?, last_error_code = ?
  WHERE id = ? AND state = 'running'`;

const COUNTS = `
  SELECT
    count(*) FILTER (WHERE state = 'queued') AS queued,
    count(*) FILTER (WHERE state = 'running') AS running,
    count(*) FILTER (WHERE state = 'failed') AS failed,
    count(*) FILTER (WHERE state = 'done' AND finished_at >= ?) AS done,
    (SELECT last_error_code FROM extraction_jobs WHERE last_error_code IS NOT NULL
     ORDER BY coalesce(finished_at, next_attempt_at) DESC, id DESC LIMIT 1) AS lastErrorCode
  FROM extraction_jobs`;

function queueOver(db: SqliteDriver, lock: WriteLock): Omit<ExtractionQueue, "counts"> {
  const write = <T>(fn: () => T): Promise<T> => writeTx(db, lock, fn);
  const bySession = db.prepare("SELECT * FROM extraction_jobs WHERE session_id = ?");
  return {
    enqueue: (input) =>
      write(() => {
        const { id, sessionId, transcriptPath, repoScope, repoRoot, now, notBefore } = input;
        db.prepare(UPSERT).run(id, sessionId, transcriptPath, repoScope, repoRoot, now, notBefore);
        return toJob(bySession.get<JobRow>(sessionId) as JobRow);
      }),
    claimNext: (now) =>
      write(() => {
        const row = db.prepare(CLAIM).get<JobRow>(now);
        return row === undefined ? null : toJob(row);
      }),
    complete: (id, r) =>
      write(() => void db.prepare(COMPLETE).run(r.entriesDone, r.factsSaved, r.skipReason, r.now, id)),
    fail: (id, r) =>
      write(() => {
        if (r.retryAt === null) db.prepare(FAIL).run(r.now, r.code, id);
        else db.prepare(RETRY).run(r.retryAt, r.code, id);
      }),
    resetRunning: (now) =>
      write(() =>
        Number(db.prepare("UPDATE extraction_jobs SET state = 'queued', next_attempt_at = ? WHERE state = 'running'").run(now).changes),
      ),
    deleteFinishedBefore: (cutoff) =>
      write(() =>
        Number(db.prepare("DELETE FROM extraction_jobs WHERE state IN ('done','failed') AND finished_at < ?").run(cutoff).changes),
      ),
  };
}

export async function openSqliteExtractionQueue(opts: {
  readonly path: string;
  readonly now?: () => number;
}): Promise<ExtractionQueue & { close(): Promise<void> }> {
  const db = openNodeDriver(opts.path);
  try {
    applyConnectionPragmas(db);
    migrate(db, MIGRATIONS, opts.now ?? Date.now);
  } catch (error) {
    db.close();
    throw error;
  }
  const lock = createWriteLock();
  let closed = false;
  return {
    ...queueOver(db, lock),
    counts: async (since) => ({ ...(db.prepare(COUNTS).get(since) as Awaited<ReturnType<ExtractionQueue["counts"]>>) }),
    close: async () => {
      if (closed) return;
      closed = true;
      await lock.idle();
      db.close();
    },
  };
}
