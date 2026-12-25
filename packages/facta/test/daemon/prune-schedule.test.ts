import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryStore } from "../../src/adapters/memory/index.ts";
import { createPruneSchedule, type PruneSchedule } from "../../src/daemon/prune-schedule.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.UTC(2026, 0, 1);

const schedules: PruneSchedule[] = [];

function setup({ random = 0 } = {}) {
  const store = createMemoryStore();
  const calls: string[] = [];
  const stub: { gate: Promise<void> | null; fail: Error | null; open: boolean } = { gate: null, fail: null, open: true };
  const warnings: unknown[] = [];
  const schedule = createPruneSchedule({
    prune: async () => {
      calls.push("prune");
      await stub.gate;
      if (stub.fail !== null) throw stub.fail;
    },
    retention: {
      sweepExpired: async () => {
        calls.push("sweep");
        return { componentsSwept: 0, contentDropped: 0 };
      },
    },
    logGate: async () => () => stub.open,
    syncLoop: { notifyLocalWrite: () => void calls.push("nudge") },
    store,
    timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (handle) => clearTimeout(handle as NodeJS.Timeout) },
    random: () => random,
    wallMs: () => Date.now(),
    log: { warn: (_message, fields) => void warnings.push(fields) },
  });
  schedules.push(schedule);
  return { schedule, store, calls, stub, warnings };
}

const after = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const ran = ["prune", "sweep", "nudge"];

describe("prune schedule", () => {
  beforeEach(() => vi.useFakeTimers({ now: START }));
  afterEach(async () => {
    await Promise.all(schedules.splice(0).map((s) => s.stop()));
    vi.useRealTimers();
  });

  it("runs 10 minutes after start, records it, and again a day later", async () => {
    const { schedule, store, calls } = setup();
    schedule.start();
    await after(10 * MINUTE - 1);
    expect(calls).toEqual([]);
    await after(1);
    expect(calls).toEqual(ran);
    expect(await store.sync.getValue("lastPruneAt")).toBe(String(START + 10 * MINUTE));
    await after(24 * HOUR);
    expect(calls).toEqual([...ran, ...ran]);
  });

  it("skips the first run when the last one is younger than 20 h", async () => {
    const { schedule, store, calls } = setup();
    await store.transact((tx) => tx.sync.setValue("lastPruneAt", String(START - 19 * HOUR)));
    schedule.start();
    await after(10 * MINUTE);
    expect(calls).toEqual([]);
    await after(24 * HOUR);
    expect(calls).toEqual(ran);
  });

  it("runs the first time when the last run is older than 20 h", async () => {
    const { schedule, store, calls } = setup();
    await store.transact((tx) => tx.sync.setValue("lastPruneAt", String(START - 20 * HOUR)));
    schedule.start();
    await after(10 * MINUTE);
    expect(calls).toEqual(ran);
  });

  it("adds up to 60 minutes of jitter to the day", async () => {
    const { schedule, calls } = setup({ random: 0.999999 });
    schedule.start();
    await after(10 * MINUTE);
    await after(24 * HOUR + 59 * MINUTE);
    expect(calls).toEqual(ran);
    await after(MINUTE);
    expect(calls).toEqual([...ran, ...ran]);
  });

  it("never overlaps runs, and stop waits for the running one and starts no other", async () => {
    const { schedule, calls, stub } = setup();
    let release = (): void => undefined;
    stub.gate = new Promise((resolve) => (release = resolve));
    schedule.start();
    await after(10 * MINUTE);
    await after(72 * HOUR);
    expect(calls).toEqual(["prune"]);
    let stopped = false;
    const stopping = schedule.stop().then(() => (stopped = true));
    await after(0);
    expect(stopped).toBe(false);
    release();
    await stopping;
    await after(72 * HOUR);
    expect(calls).toEqual(ran);
  });

  it("tries again a day after a failed run, without recording it", async () => {
    const { schedule, store, calls, stub, warnings } = setup();
    stub.fail = new Error("made up");
    schedule.start();
    await after(10 * MINUTE);
    expect([calls, warnings.length, await store.sync.getValue("lastPruneAt")]).toEqual([["prune"], 1, undefined]);
    stub.fail = null;
    await after(24 * HOUR);
    expect(calls).toEqual(["prune", ...ran]);
  });

  it("waits while the log gate is shut, and asks again 10 minutes later", async () => {
    const { schedule, store, calls, stub } = setup();
    stub.open = false;
    schedule.start();
    await after(10 * MINUTE);
    expect([calls, await store.sync.getValue("lastPruneAt")]).toEqual([[], undefined]);
    stub.open = true;
    await after(10 * MINUTE);
    expect(calls).toEqual(ran);
  });

  it("does not record a run the gate shut during", async () => {
    const { schedule, store, calls, stub } = setup();
    let release = (): void => undefined;
    stub.gate = new Promise((resolve) => (release = resolve));
    schedule.start();
    await after(10 * MINUTE);
    stub.open = false;
    release();
    await after(0);
    expect([calls, await store.sync.getValue("lastPruneAt")]).toEqual([ran, undefined]);
  });
});
