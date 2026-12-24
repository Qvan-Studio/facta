import {
  MAX_INTERRUPTIONS,
  type EnqueueInput,
  type ExtractionCounts,
  type ExtractionJob,
  type ExtractionQueue,
} from "../../core/ports/index.ts";

/* The in-memory ExtractionQueue: the contract suite's reference, used by tests. */

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const finished = (job: ExtractionJob): boolean => job.state === "done" || job.state === "failed";
const errorTime = (job: ExtractionJob): number => job.finishedAt ?? job.nextAttemptAt;

const startOver = (now: number) =>
  ({
    state: "queued",
    attempts: 0,
    interruptions: 0,
    rerunAt: null,
    enqueuedAt: now,
    finishedAt: null,
    skipReason: null,
    factsSaved: 0,
  }) as const;

/** A job that just ended runs again if a handoff arrived while it ran. */
const settle = (job: ExtractionJob, now: number): ExtractionJob =>
  job.rerunAt === null ? job : { ...job, ...startOver(now), nextAttemptAt: job.rerunAt };

function interrupted(job: ExtractionJob, now: number): ExtractionJob {
  const interruptions = job.interruptions + 1;
  if (interruptions >= MAX_INTERRUPTIONS) {
    return settle({ ...job, state: "failed", interruptions, finishedAt: now, lastErrorCode: "interrupted" }, now);
  }
  const attempts = Math.max(job.attempts - 1, 0);
  return { ...job, state: "queued", attempts, interruptions, rerunAt: null, nextAttemptAt: now };
}

function upsert(existing: ExtractionJob | undefined, input: EnqueueInput): ExtractionJob {
  const { sessionId, transcriptPath, repoScope, repoRoot, notBefore, now } = input;
  const target = { transcriptPath, repoScope, repoRoot, nextAttemptAt: notBefore };
  const fresh = startOver(now);
  if (existing === undefined) {
    return { id: input.id, sessionId, entriesDone: 0, lastErrorCode: null, ...target, ...fresh };
  }
  if (existing.state === "running") {
    const rerunAt = Math.min(existing.rerunAt ?? notBefore, notBefore);
    return { ...existing, transcriptPath, repoScope, repoRoot, rerunAt };
  }
  return existing.state === "queued" ? { ...existing, ...target } : { ...existing, ...target, ...fresh };
}

function countJobs(jobs: readonly ExtractionJob[], since: number): ExtractionCounts {
  const of = (state: ExtractionJob["state"]): number => jobs.filter((job) => job.state === state).length;
  const erred = jobs
    .filter((job) => job.lastErrorCode !== null)
    .sort((a, b) => errorTime(b) - errorTime(a) || compare(b.id, a.id));
  return {
    queued: of("queued"),
    running: of("running"),
    failed: of("failed"),
    done: jobs.filter((job) => job.state === "done" && (job.finishedAt ?? 0) >= since).length,
    lastErrorCode: erred[0]?.lastErrorCode ?? null,
  };
}

export function createMemoryExtractionQueue(): ExtractionQueue & { close(): Promise<void> } {
  let jobs: ReadonlyMap<string, ExtractionJob> = new Map(); // by sessionId
  const put = (job: ExtractionJob): ExtractionJob => {
    jobs = new Map(jobs).set(job.sessionId, job);
    return job;
  };
  const all = (): ExtractionJob[] => [...jobs.values()];
  const onRunning = (id: string, change: (job: ExtractionJob) => ExtractionJob): void => {
    const job = all().find((candidate) => candidate.id === id && candidate.state === "running");
    if (job !== undefined) put(change(job));
  };

  return {
    enqueue: async (input) => put(upsert(jobs.get(input.sessionId), input)),
    claimNext: async (now) => {
      const [next] = all()
        .filter((job) => job.state === "queued" && job.nextAttemptAt <= now)
        .sort((a, b) => a.enqueuedAt - b.enqueuedAt || compare(a.id, b.id));
      return next === undefined ? null : put({ ...next, state: "running", attempts: next.attempts + 1 });
    },
    complete: async (id, { entriesDone, factsSaved, skipReason, now }) =>
      onRunning(id, (job) => {
        const done = { state: "done", entriesDone, factsSaved, skipReason, finishedAt: now, lastErrorCode: null } as const;
        return settle({ ...job, ...done, interruptions: 0 }, now);
      }),
    fail: async (id, { code, retryAt, now }) =>
      onRunning(id, (job) => {
        const failed = { ...job, lastErrorCode: code, interruptions: 0 };
        return retryAt === null
          ? settle({ ...failed, state: "failed", finishedAt: now }, now)
          : { ...failed, state: "queued", nextAttemptAt: retryAt, rerunAt: null };
      }),
    resetRunning: async (now) => {
      const stuck = all().filter((job) => job.state === "running");
      for (const job of stuck) put(interrupted(job, now));
      return stuck.length;
    },
    deleteFinishedBefore: async (cutoff) => {
      const old = all().filter((job) => finished(job) && (job.finishedAt ?? cutoff) < cutoff);
      const gone = new Set(old.map((job) => job.sessionId));
      jobs = new Map([...jobs].filter(([sessionId]) => !gone.has(sessionId)));
      return old.length;
    },
    counts: async (since) => countJobs(all(), since),
    close: async () => undefined,
  };
}
