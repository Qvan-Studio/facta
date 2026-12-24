import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryExtractionQueue } from "../../../src/adapters/memory/extraction-queue.ts";
import type { ExtractSessionDeps } from "../../../src/app/extract-session.ts";
import { startExtractionWorker } from "../../../src/daemon/extraction/worker.ts";

const T0 = 1_700_000_000_000;
const DAY = 86_400_000;
const id = (n: number): string => `0190a000-0000-7000-8000-00000000000${n}`;

describe("startExtractionWorker", () => {
  beforeEach(() => void vi.useFakeTimers({ now: T0 }));
  afterEach(() => void vi.useRealTimers());

  function setup() {
    const queue = createMemoryExtractionQueue();
    const paths: string[] = [];
    const logs: string[] = [];
    const deps: ExtractSessionDeps = {
      queue,
      extractor: { id: "x", extract: async () => [] },
      readTranscriptLines: async (path) => (paths.push(path), []),
      memory: { rememberExtracted: async () => Promise.reject(new Error("unused")) },
      now: () => Date.now(),
      log: (event) => void logs.push(event),
    };
    const add = (n: number, notBefore = Date.now()) =>
      queue.enqueue({
        id: id(n), sessionId: `s-${n}`, transcriptPath: `/work/s-${n}.jsonl`, repoScope: "global",
        repoRoot: "/work", notBefore, now: Date.now(),
      });
    const stop = new AbortController();
    return { queue, deps, paths, logs, add, stop };
  }

  it("requeues jobs left running and deletes old records before it starts", async () => {
    const { queue, deps, paths, add, stop } = setup();
    await add(1, T0 - 40 * DAY);
    await queue.claimNext(T0);
    await queue.complete(id(1), { entriesDone: 0, factsSaved: 0, skipReason: null, now: T0 - 31 * DAY });
    await add(2);
    await queue.claimNext(T0); // left running by a killed daemon
    const worker = startExtractionWorker(deps, stop.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(paths).toEqual(["/work/s-2.jsonl"]);
    expect((await queue.counts(0)).done).toBe(1); // the old one is gone, job 2 finished
    stop.abort();
    await worker.done;
  });

  it("runs every due job, then waits for a wake or 30 seconds", async () => {
    const { deps, paths, add, stop } = setup();
    await add(1);
    await add(2);
    const worker = startExtractionWorker(deps, stop.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(paths).toHaveLength(2);
    await add(3);
    worker.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(paths).toHaveLength(3);
    await add(4);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(paths).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(paths).toHaveLength(4);
    stop.abort();
    await worker.done;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("deletes old records again every 24 hours", async () => {
    const { queue, deps, add, stop } = setup();
    // Finished almost 30 days ago, so it expires an hour after the worker starts. Waiting the 30 days out
    // here would take about 89,000 idle ticks, too slow for a busy machine.
    await add(1, T0 - 40 * DAY);
    await queue.claimNext(T0);
    await queue.complete(id(1), { entriesDone: 0, factsSaved: 0, skipReason: null, now: T0 - 30 * DAY + 3_600_000 });
    const worker = startExtractionWorker(deps, stop.signal);
    await vi.advanceTimersByTimeAsync(DAY - 1000);
    expect((await queue.counts(0)).done).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await queue.counts(0)).done).toBe(0);
    stop.abort();
    await worker.done;
  });

  it("runs a job again when neither its result nor its failure could be written", async () => {
    const { queue, deps, paths, add, stop } = setup();
    const broken = async (): Promise<never> => Promise.reject(new Error("made up"));
    let failures = 1;
    const flaky = {
      ...queue,
      complete: (...args: Parameters<typeof queue.complete>) => (failures > 0 ? broken() : queue.complete(...args)),
      fail: (...args: Parameters<typeof queue.fail>) => (failures-- > 0 ? broken() : queue.fail(...args)),
    };
    await add(1);
    const worker = startExtractionWorker({ ...deps, queue: flaky }, stop.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect((await queue.counts(0)).running).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(paths).toHaveLength(2);
    expect(await queue.counts(0)).toMatchObject({ running: 0, done: 1 });
    stop.abort();
    await worker.done;
  });

  it("survives a failing queue", async () => {
    const { deps, logs, stop } = setup();
    const claimNext = vi.fn().mockRejectedValue(new Error("made up"));
    const worker = startExtractionWorker({ ...deps, queue: { ...deps.queue, claimNext } }, stop.signal);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(claimNext).toHaveBeenCalledTimes(2);
    expect(logs).toContain("worker_error");
    stop.abort();
    await worker.done;
  });
});
