import { MAX_INTERRUPTIONS, type ExtractionJob, type ExtractionQueue } from "../../core/ports/index.ts";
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
  readonly interruptions: number;
  readonly rerun_at: number | null;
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
  interruptions: row.interruptions,
  rerunAt: row.rerun_at,
});

// A queued row only moves and takes the new target; a done or failed row also starts over. A
// running row keeps running and notes in rerun_at the earliest time it was asked for again.
// Every expression on the right of SET reads the row as it was.
const UPSERT = `
  INSERT INTO extraction_jobs
    (id, session_id, transcript_path, repo_scope, repo_root, state, enqueued_at, next_attempt_at)
  VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)
  ON CONFLICT (session_id) DO UPDATE SET
    transcript_path = excluded.transcript_path,
    repo_scope = excluded.repo_scope,
    repo_root = excluded.repo_root,
    next_attempt_at = CASE state WHEN 'running' THEN next_attempt_at ELSE excluded.next_attempt_at END,
    rerun_at = CASE state WHEN 'running'
      THEN min(coalesce(rerun_at, excluded.next_attempt_at), excluded.next_attempt_at) END,
    state = CASE state WHEN 'running' THEN 'running' ELSE 'queued' END,
    attempts = CASE WHEN state IN ('queued','running') THEN attempts ELSE 0 END,
    interruptions = CASE WHEN state IN ('queued','running') THEN interruptions ELSE 0 END,
    enqueued_at = CASE WHEN state IN ('queued','running') THEN enqueued_at ELSE excluded.enqueued_at END,
    facts_saved = CASE WHEN state IN ('queued','running') THEN facts_saved ELSE 0 END,
    finished_at = NULL,
    skip_reason = NULL`;

const CLAIM = `
  UPDATE extraction_jobs SET state = 'running', attempts = attempts + 1
  WHERE id = (SELECT id FROM extraction_jobs WHERE state = 'queued' AND next_attempt_at <= ?
              ORDER BY enqueued_at, id LIMIT 1)
  RETURNING *`;

const COMPLETE = `
  UPDATE extraction_jobs SET state = 'done', entries_done = ?, facts_saved = ?, skip_reason = ?,
    finished_at = ?, last_error_code = NULL, interruptions = 0
  WHERE id = ? AND state = 'running'`;

const FAIL = `
  UPDATE extraction_jobs SET state = 'failed', finished_at = ?, last_error_code = ?, interruptions = 0
  WHERE id = ? AND state = 'running'`;

const RETRY = `
  UPDATE extraction_jobs SET state = 'queued', next_attempt_at = ?, last_error_code = ?, interruptions = 0,
    rerun_at = NULL
  WHERE id = ? AND state = 'running'`;

// The last interruption allowed; run before REQUEUE_INTERRUPTED, which takes the rest.
const FAIL_INTERRUPTED = `
  UPDATE extraction_jobs SET state = 'failed', finished_at = ?, last_error_code = 'interrupted',
    interruptions = interruptions + 1
  WHERE state = 'running' AND interruptions + 1 >= ?`;

// The claim counted an attempt that never got an answer, so it is given back.
const REQUEUE_INTERRUPTED = `
  UPDATE extraction_jobs SET state = 'queued', next_attempt_at = ?, attempts = max(attempts - 1, 0),
    interruptions = interruptions + 1, rerun_at = NULL
  WHERE state = 'running'`;

// A job that just ended runs again if a handoff arrived while it ran.
const RERUN = `
  UPDATE extraction_jobs SET state = 'queued', next_attempt_at = rerun_at, rerun_at = NULL, attempts = 0,
    interruptions = 0, enqueued_at = finished_at, finished_at = NULL, skip_reason = NULL, facts_saved = 0
  WHERE state IN ('done','failed') AND rerun_at IS NOT NULL`;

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
      write(() => {
        db.prepare(COMPLETE).run(r.entriesDone, r.factsSaved, r.skipReason, r.now, id);
        db.prepare(RERUN).run();
      }),
    fail: (id, r) =>
      write(() => {
        if (r.retryAt !== null) return void db.prepare(RETRY).run(r.retryAt, r.code, id);
        db.prepare(FAIL).run(r.now, r.code, id);
        db.prepare(RERUN).run();
      }),
    resetRunning: (now) =>
      write(() => {
        const failed = Number(db.prepare(FAIL_INTERRUPTED).run(now, MAX_INTERRUPTIONS).changes);
        const requeued = Number(db.prepare(REQUEUE_INTERRUPTED).run(now).changes);
        db.prepare(RERUN).run();
        return failed + requeued;
      }),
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
