import { describe, expect, it, vi } from "vitest";
import { startEmbedWorker } from "../../src/daemon/embed-worker.ts";
import type { Logger } from "../../src/daemon/log.ts";

function fakeLog(): Logger & { calls: { msg: string; fields?: unknown }[] } {
  const calls: { msg: string; fields?: unknown }[] = [];
  const record = (msg: string, fields?: unknown): void => void calls.push({ msg, fields });
  const log: Logger & { calls: typeof calls } = {
    calls,
    debug: record,
    info: record,
    warn: record,
    error: record,
    child: () => log,
  };
  return log;
}

describe("startEmbedWorker", () => {
  it("runs one batch of 32 after kick", async () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn().mockResolvedValue({ embedded: 1, remaining: 0 });
      const worker = startEmbedWorker(run, fakeLog(), { idleMs: 1_000_000 });
      await vi.advanceTimersByTimeAsync(0);
      run.mockClear();
      worker.kick();
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledWith(32);
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("loops while remaining > 0, one batch at a time", async () => {
    vi.useFakeTimers();
    try {
      let active = 0;
      let maxActive = 0;
      const remaining = [64, 32, 0];
      const run = vi.fn(async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active--;
        return { embedded: 32, remaining: remaining.shift() ?? 0 };
      });
      const worker = startEmbedWorker(run, fakeLog(), { idleMs: 1_000_000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(3);
      expect(maxActive).toBe(1);
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("polls every idleMs when idle", async () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn().mockResolvedValue({ embedded: 0, remaining: 0 });
      const worker = startEmbedWorker(run, fakeLog(), { idleMs: 2000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1999);
      expect(run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledTimes(2);
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off 1 s, 2 s, 4 s ... capped at maxBackoffMs, logging only the error name", async () => {
    vi.useFakeTimers();
    try {
      const log = fakeLog();
      const run = vi.fn().mockRejectedValue(Object.assign(new Error("Use pnpm in this repo"), { name: "BoomError" }));
      const worker = startEmbedWorker(run, log, { idleMs: 10, maxBackoffMs: 3000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(run).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2000);
      expect(run).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(2999); // capped at 3000, not 4000
      expect(run).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledTimes(4);
      expect(JSON.stringify(log.calls)).not.toContain("pnpm");
      expect(JSON.stringify(log.calls)).toContain("BoomError");
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets the backoff after a success", async () => {
    vi.useFakeTimers();
    try {
      const run = vi
        .fn()
        .mockRejectedValueOnce(new Error("x"))
        .mockRejectedValueOnce(new Error("x"))
        .mockResolvedValueOnce({ embedded: 1, remaining: 0 })
        .mockRejectedValueOnce(new Error("x"))
        .mockResolvedValue({ embedded: 0, remaining: 0 });
      const worker = startEmbedWorker(run, fakeLog(), { idleMs: 100 });
      await vi.advanceTimersByTimeAsync(0); // fail #1
      await vi.advanceTimersByTimeAsync(1000); // fail #2
      await vi.advanceTimersByTimeAsync(2000); // success
      expect(run).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(100); // idle poll: fail #3
      expect(run).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(999);
      expect(run).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(1); // backoff restarted at 1 s
      expect(run).toHaveBeenCalledTimes(5);
      await worker.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stop waits for the running batch and starts no further one", async () => {
    let release: (value: { embedded: number; remaining: number }) => void = () => undefined;
    const run = vi.fn(
      () => new Promise<{ embedded: number; remaining: number }>((resolve) => void (release = resolve)),
    );
    const worker = startEmbedWorker(run, fakeLog(), { idleMs: 5 });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    let stopped = false;
    const stopping = worker.stop().then(() => void (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    release({ embedded: 1, remaining: 5 }); // more work remains, but the worker must not continue
    await stopping;
    expect(stopped).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    worker.kick(); // after stop: a no-op
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(run).toHaveBeenCalledTimes(1);
  });
});
