import type { MemoryScope } from "../op/types.ts";

/*
 * The queue of sessions waiting for extraction. A port of its own, not part of `Store`: jobs are
 * device-local housekeeping, never synced and never part of an op transaction. A job holds the
 * transcript's path, never its text.
 */

export type ExtractionJobState = "queued" | "running" | "done" | "failed";
export type ExtractionSkipReason = "non_interactive" | "outside_git_repo" | "no_new_entries" | null;

export interface ExtractionJob {
  readonly id: string; // UUIDv7
  readonly sessionId: string; // unique
  readonly transcriptPath: string;
  readonly repoScope: MemoryScope;
  readonly repoRoot: string;
  readonly state: ExtractionJobState;
  readonly attempts: number;
  readonly entriesDone: number; // filtered entries already extracted
  readonly enqueuedAt: number; // ms since epoch
  readonly nextAttemptAt: number;
  readonly finishedAt: number | null;
  readonly lastErrorCode: string | null;
  readonly skipReason: ExtractionSkipReason;
  readonly factsSaved: number;
}

export interface EnqueueInput {
  readonly id: string;
  readonly sessionId: string;
  readonly transcriptPath: string;
  readonly repoScope: MemoryScope;
  readonly repoRoot: string;
  readonly notBefore: number;
  readonly now: number;
}

export interface CompleteInput {
  readonly entriesDone: number;
  readonly factsSaved: number;
  readonly skipReason: ExtractionSkipReason;
  readonly now: number;
}

export interface FailInput {
  readonly code: string;
  readonly retryAt: number | null; // null: the job is failed for good
  readonly now: number;
}

export interface ExtractionCounts {
  readonly queued: number;
  readonly running: number;
  readonly failed: number;
  readonly done: number; // finished at or after `since`
  readonly lastErrorCode: string | null;
}

export interface ExtractionQueue {
  /** Upsert by sessionId. New: queued at notBefore. queued: nextAttemptAt = notBefore (path and
   *  scope updated). done or failed: queued at notBefore, attempts reset, entriesDone kept.
   *  running: unchanged. */
  enqueue(input: EnqueueInput): Promise<ExtractionJob>;
  /** The oldest due queued job becomes running and its attempts go up by one. */
  claimNext(now: number): Promise<ExtractionJob | null>;
  /** `complete` and `fail` act only on a running job. */
  complete(id: string, result: CompleteInput): Promise<void>;
  fail(id: string, result: FailInput): Promise<void>;
  /** Jobs a stopped daemon left running return to queued; returns how many. */
  resetRunning(now: number): Promise<number>;
  /** Deletes done and failed jobs whose finishedAt is older than `cutoff`; returns how many. */
  deleteFinishedBefore(cutoff: number): Promise<number>;
  counts(since: number): Promise<ExtractionCounts>;
}
