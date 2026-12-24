import { afterEach, describe, expect, it } from "vitest";
import { MAX_INTERRUPTIONS, type EnqueueInput, type ExtractionQueue } from "../../src/core/ports/index.ts";

/*
 * Every ExtractionQueue adapter must pass this. Written against the port only.
 */

export type MakeQueue = () => Promise<ExtractionQueue & { close(): Promise<void> }>;

const T0 = 1_700_000_000_000;
const DAY = 86_400_000;
const id = (n: number): string => `0190a000-0000-7000-8000-${String(n).padStart(12, "0")}`;

const input = (n: number, over: Partial<EnqueueInput> = {}): EnqueueInput => ({
  id: id(n),
  sessionId: `session-${n}`,
  transcriptPath: `/work/transcripts/session-${n}.jsonl`,
  repoScope: "repo:acme/widgets",
  repoRoot: "/work/widgets",
  notBefore: T0,
  now: T0,
  ...over,
});

const DONE = { entriesDone: 3, factsSaved: 2, skipReason: null } as const;

export function runExtractionQueueContract(makeQueue: MakeQueue): void {
  describe("ExtractionQueue contract", () => {
    const opened: { close(): Promise<void> }[] = [];
    afterEach(async () => {
      await Promise.all(opened.splice(0).map((q) => q.close()));
    });
    async function open(): Promise<ExtractionQueue> {
      const queue = await makeQueue();
      opened.push(queue);
      return queue;
    }
    /** One job, claimed. */
    async function running(queue: ExtractionQueue, n = 1): Promise<string> {
      await queue.enqueue(input(n));
      const job = await queue.claimNext(T0);
      expect(job?.id).toBe(id(n));
      return id(n);
    }

    it("queues a new job with every field, and claims it once it is due", async () => {
      const queue = await open();
      const job = await queue.enqueue(input(1, { notBefore: T0 + 10 }));
      expect(job).toEqual({
        id: id(1), sessionId: "session-1", transcriptPath: "/work/transcripts/session-1.jsonl",
        repoScope: "repo:acme/widgets", repoRoot: "/work/widgets", state: "queued", attempts: 0, entriesDone: 0,
        enqueuedAt: T0, nextAttemptAt: T0 + 10, finishedAt: null, lastErrorCode: null, skipReason: null, factsSaved: 0,
        interruptions: 0, rerunAt: null,
      });
      expect(await queue.claimNext(T0 + 9)).toBeNull();
      expect(await queue.claimNext(T0 + 10)).toEqual({ ...job, state: "running", attempts: 1 });
      expect(await queue.claimNext(T0 + 10)).toBeNull();
    });

    it("claims the oldest due job first", async () => {
      const queue = await open();
      await queue.enqueue(input(2, { now: T0 + 5 }));
      await queue.enqueue(input(1, { now: T0 + 9 }));
      await queue.enqueue(input(3, { now: T0, notBefore: T0 + 100 }));
      expect((await queue.claimNext(T0 + 20))?.sessionId).toBe("session-2");
      expect((await queue.claimNext(T0 + 20))?.sessionId).toBe("session-1");
      expect(await queue.claimNext(T0 + 20)).toBeNull();
    });

    it("slides a queued job to the new time and takes the new path and scope, keeping its id", async () => {
      const queue = await open();
      await queue.enqueue(input(1, { notBefore: T0 + 600 }));
      const again = await queue.enqueue(
        input(1, { id: id(9), transcriptPath: "/work/b.jsonl", repoScope: "repo:acme/gadgets", repoRoot: "/work/g", notBefore: T0 + 900, now: T0 + 300 }),
      );
      expect(again).toMatchObject({
        id: id(1), transcriptPath: "/work/b.jsonl", repoScope: "repo:acme/gadgets", repoRoot: "/work/g",
        nextAttemptAt: T0 + 900, enqueuedAt: T0, state: "queued",
      });
      expect((await queue.enqueue(input(1, { notBefore: T0 }))).nextAttemptAt).toBe(T0);
    });

    it("records a handoff on a running job, keeping the earliest time asked for", async () => {
      const queue = await open();
      await queue.enqueue(input(1));
      const claimed = await queue.claimNext(T0);
      const first = await queue.enqueue(input(1, { transcriptPath: "/work/b.jsonl", notBefore: T0 + 50, now: T0 + 1 }));
      expect(first).toEqual({ ...claimed, transcriptPath: "/work/b.jsonl", rerunAt: T0 + 50 });
      expect(await queue.enqueue(input(1, { notBefore: T0 + 5 }))).toMatchObject({ state: "running", rerunAt: T0 + 5 });
      expect(await queue.enqueue(input(1, { notBefore: T0 + 90 }))).toMatchObject({ state: "running", rerunAt: T0 + 5 });
    });

    it("queues a completed job again when a handoff arrived while it ran", async () => {
      const queue = await open();
      const jobId = await running(queue);
      await queue.enqueue(input(1, { notBefore: T0 + 5 }));
      await queue.complete(jobId, { ...DONE, now: T0 + 7 });
      expect(await queue.counts(0)).toMatchObject({ queued: 1, running: 0, done: 0 });
      expect(await queue.claimNext(T0 + 4)).toBeNull();
      expect(await queue.claimNext(T0 + 7)).toMatchObject({
        id: jobId, attempts: 1, entriesDone: 3, factsSaved: 0, finishedAt: null, rerunAt: null, enqueuedAt: T0 + 7,
      });
      await queue.complete(jobId, { ...DONE, now: T0 + 8 });
      expect(await queue.counts(0)).toMatchObject({ queued: 0, done: 1 });
    });

    it("queues a job that failed for good again when a handoff arrived while it ran", async () => {
      const queue = await open();
      const jobId = await running(queue);
      await queue.enqueue(input(1, { notBefore: T0 + 5 }));
      await queue.fail(jobId, { code: "auth", retryAt: null, now: T0 + 6 });
      expect(await queue.counts(0)).toMatchObject({ queued: 1, failed: 0, lastErrorCode: "auth" });
      expect(await queue.claimNext(T0 + 6)).toMatchObject({ attempts: 1, finishedAt: null, rerunAt: null });
    });

    it("lets a retry stand in for a handoff that arrived while the job ran", async () => {
      const queue = await open();
      const jobId = await running(queue);
      await queue.enqueue(input(1, { notBefore: T0 }));
      await queue.fail(jobId, { code: "timeout", retryAt: T0 + 60, now: T0 });
      expect(await queue.claimNext(T0 + 59)).toBeNull();
      expect(await queue.claimNext(T0 + 60)).toMatchObject({ attempts: 2, rerunAt: null });
      await queue.complete(jobId, { ...DONE, now: T0 + 61 });
      expect(await queue.counts(0)).toMatchObject({ queued: 0, done: 1 });
    });

    it("queues a done job again, with attempts reset and entriesDone kept", async () => {
      const queue = await open();
      const jobId = await running(queue);
      await queue.complete(jobId, { ...DONE, now: T0 + 1 });
      const again = await queue.enqueue(input(1, { notBefore: T0 + 60, now: T0 + 50 }));
      expect(again).toMatchObject({
        state: "queued", attempts: 0, entriesDone: 3, factsSaved: 0, finishedAt: null, skipReason: null,
        enqueuedAt: T0 + 50, nextAttemptAt: T0 + 60,
      });
    });

    it("records a retry, then a final failure, and queues the failed job again", async () => {
      const queue = await open();
      const jobId = await running(queue);
      await queue.fail(jobId, { code: "timeout", retryAt: T0 + 60, now: T0 });
      expect(await queue.claimNext(T0 + 59)).toBeNull();
      expect(await queue.claimNext(T0 + 60)).toMatchObject({ attempts: 2, lastErrorCode: "timeout" });
      await queue.fail(jobId, { code: "auth", retryAt: null, now: T0 + 61 });
      expect(await queue.claimNext(T0 + 10_000)).toBeNull();
      expect(await queue.counts(0)).toMatchObject({ failed: 1, lastErrorCode: "auth" });
      expect(await queue.enqueue(input(1))).toMatchObject({ state: "queued", attempts: 0, finishedAt: null });
    });

    it("records a skip reason, and a success clears the last error", async () => {
      const queue = await open();
      const jobId = await running(queue);
      await queue.fail(jobId, { code: "timeout", retryAt: T0, now: T0 });
      await queue.claimNext(T0);
      await queue.complete(jobId, { entriesDone: 0, factsSaved: 0, skipReason: "non_interactive", now: T0 + 2 });
      const again = await queue.counts(0);
      expect(again).toEqual({ queued: 0, running: 0, failed: 0, done: 1, lastErrorCode: null });
    });

    it("ignores complete and fail for a job that is not running", async () => {
      const queue = await open();
      await queue.enqueue(input(1));
      await queue.complete(id(1), { ...DONE, now: T0 });
      await queue.fail(id(1), { code: "auth", retryAt: null, now: T0 });
      expect(await queue.counts(0)).toMatchObject({ queued: 1, done: 0, failed: 0, lastErrorCode: null });
    });

    it("returns running jobs to the queue without using up an attempt", async () => {
      const queue = await open();
      await running(queue, 1);
      await queue.enqueue(input(1, { notBefore: T0 + 500 }));
      await queue.enqueue(input(2, { notBefore: T0 + 999 }));
      expect(await queue.resetRunning(T0 + 5)).toBe(1);
      expect(await queue.claimNext(T0 + 5)).toMatchObject({ sessionId: "session-1", attempts: 1, interruptions: 1, rerunAt: null });
    });

    /** Claims and interrupts `times` times in a row. */
    async function interrupt(queue: ExtractionQueue, times: number): Promise<void> {
      for (let i = 0; i < times; i += 1) {
        expect(await queue.claimNext(T0)).not.toBeNull();
        expect(await queue.resetRunning(T0)).toBe(1);
      }
    }

    it("fails a job that is interrupted again and again, and a new handoff starts it over", async () => {
      const queue = await open();
      await queue.enqueue(input(1));
      await interrupt(queue, MAX_INTERRUPTIONS - 1);
      expect(await queue.counts(0)).toMatchObject({ queued: 1, failed: 0, lastErrorCode: null });
      await interrupt(queue, 1);
      expect(await queue.counts(0)).toMatchObject({ queued: 0, running: 0, failed: 1, lastErrorCode: "interrupted" });
      expect(await queue.claimNext(T0 + 10_000)).toBeNull();
      expect(await queue.enqueue(input(1))).toMatchObject({ state: "queued", attempts: 0, interruptions: 0 });
    });

    it("counts interruptions in a row only: an answer resets them, a handoff to a queued job does not", async () => {
      const queue = await open();
      await queue.enqueue(input(1));
      await interrupt(queue, MAX_INTERRUPTIONS - 1);
      expect(await queue.enqueue(input(1))).toMatchObject({ interruptions: MAX_INTERRUPTIONS - 1 });
      await queue.claimNext(T0);
      await queue.fail(id(1), { code: "timeout", retryAt: T0, now: T0 });
      await interrupt(queue, MAX_INTERRUPTIONS - 1);
      expect(await queue.counts(0)).toMatchObject({ queued: 1, failed: 0 });
    });

    it("queues a job interrupted for the last time again when a handoff arrived during that run", async () => {
      const queue = await open();
      await queue.enqueue(input(1));
      await interrupt(queue, MAX_INTERRUPTIONS - 1);
      await queue.claimNext(T0);
      await queue.enqueue(input(1));
      expect(await queue.resetRunning(T0)).toBe(1);
      expect(await queue.claimNext(T0)).toMatchObject({ attempts: 1, interruptions: 0, rerunAt: null });
    });

    it("deletes only finished jobs older than the cutoff", async () => {
      const queue = await open();
      const now = T0 + 100 * DAY;
      const finish = async (n: number, age: number, failed = false): Promise<void> => {
        const jobId = await running(queue, n);
        if (failed) await queue.fail(jobId, { code: "auth", retryAt: null, now: now - age });
        else await queue.complete(jobId, { ...DONE, now: now - age });
      };
      await finish(1, 30 * DAY - 3_600_000); // 29 days 23 hours: kept
      await finish(2, 30 * DAY + 1); // deleted
      await finish(3, 30 * DAY + 1, true); // deleted
      await queue.enqueue(input(4, { now: T0 })); // old but not finished
      expect(await queue.deleteFinishedBefore(now - 30 * DAY)).toBe(2);
      expect(await queue.counts(0)).toMatchObject({ queued: 1, done: 1, failed: 0 });
    });

    it("counts by state, and done only since the given time", async () => {
      const queue = await open();
      for (const [n, at] of [[1, T0 + 1], [2, T0 + 100]] as const) {
        await queue.complete(await running(queue, n), { ...DONE, now: at });
      }
      await running(queue, 3);
      await queue.enqueue(input(4));
      expect(await queue.counts(T0 + 50)).toEqual({ queued: 1, running: 1, failed: 0, done: 1, lastErrorCode: null });
      expect((await queue.counts(T0 + 1)).done).toBe(2);
    });
  });
}
