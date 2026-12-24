import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SyncSummary } from "../../src/app/sync/index.ts";
import { DeviceRefusedError } from "../../src/app/sync/refused.ts";
import { TransportError } from "../../src/core/ports/index.ts";
import { createSyncLoop, type SyncLoop } from "../../src/daemon/sync-loop.ts";

const NOTHING: SyncSummary = { pushed: 0, conflicts: 0, applied: 0, held: 0, rejected: 0, released: 0 };

interface Setup {
  readonly loop: SyncLoop;
  readonly calls: string[];
  readonly warnings: unknown[];
  /** Change these to steer the stub. */
  readonly stub: {
    fail: Error | null;
    summary: SyncSummary;
    gate: Promise<void> | null;
    auto: boolean;
    /** What the next re-read of config.json turns `auto` into. */
    fileAuto: boolean | null;
  };
}

const loops: SyncLoop[] = [];

function setup({ auto = true, intervalSeconds = 30, random = 0.5 } = {}): Setup {
  const calls: string[] = [];
  const warnings: unknown[] = [];
  const stub: Setup["stub"] = { fail: null, summary: NOTHING, gate: null, auto, fileAuto: null };
  const call = async (name: string): Promise<SyncSummary> => {
    calls.push(name);
    await stub.gate;
    if (stub.fail !== null) throw stub.fail;
    return stub.summary;
  };
  const loop = createSyncLoop({
    service: () => ({
      registerGroup: () => Promise.resolve("already-registered" as const),
      push: () => call("push"),
      pull: (opts) => call(opts?.dryRun === true ? "preview" : "pull"),
      syncOnce: (opts) => call(opts?.resync === true ? "resync" : "sync"),
    }),
    config: () => ({ auto: stub.auto, intervalSeconds }),
    refresh: async () => void (stub.auto = stub.fileAuto ?? stub.auto),
    timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (handle) => clearTimeout(handle as NodeJS.Timeout) },
    random: () => random,
    wallMs: () => Date.now(),
    log: { warn: (_message, fields) => void warnings.push(fields) },
  });
  loops.push(loop);
  return { loop, calls, warnings, stub };
}

const after = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
const offline = (): TransportError => new TransportError("offline", "made up outage");

describe("sync loop", () => {
  beforeEach(() => vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) }));
  afterEach(async () => {
    await Promise.all(loops.splice(0).map((loop) => loop.stop()));
    vi.useRealTimers();
  });

  it("asks the service for a resync when told to run one", async () => {
    const { loop, calls } = setup();
    await loop.runNow("resync");
    await loop.runNow("sync");
    expect(calls).toEqual(["resync", "sync"]);
    expect(loop.state()).toMatchObject({ state: "idle", lastPushAt: expect.any(String), lastPullAt: expect.any(String) });
  });

  it("runs 5 s after start, then every interval", async () => {
    const { loop, calls } = setup();
    loop.start();
    await after(4_999);
    expect(calls).toEqual([]);
    await after(1);
    expect(calls).toEqual(["sync"]);
    expect(loop.state().nextAttemptAt).toBe(new Date(Date.now() + 30_000).toISOString());
    await after(29_999);
    expect(calls).toHaveLength(1);
    await after(1);
    expect(calls).toHaveLength(2);
  });

  it("runs 2 s after the last of a burst of local writes", async () => {
    const { loop, calls } = setup();
    loop.start();
    await after(5_000);
    loop.notifyLocalWrite();
    await after(1_500);
    loop.notifyLocalWrite();
    await after(1_999);
    expect(calls).toHaveLength(1);
    await after(1);
    expect(calls).toHaveLength(2);
    await after(29_999);
    expect(calls).toHaveLength(2); // the interval starts again after that cycle
  });

  it("backs off with growing delays, ignores writes meanwhile, and resets on success", async () => {
    const { loop, calls, stub, warnings } = setup();
    stub.fail = offline();
    loop.start();
    await after(5_000);
    expect(loop.state()).toMatchObject({ state: "offline", lastError: "made up outage" });
    loop.notifyLocalWrite();
    await after(2_499);
    expect(calls).toHaveLength(1);
    await after(1); // 0.5 x 5 s
    expect(calls).toHaveLength(2);
    await after(5_000); // 0.5 x 10 s
    expect(calls).toHaveLength(3);
    stub.fail = null;
    await after(10_000);
    expect(calls).toHaveLength(4);
    expect(loop.state()).toMatchObject({ state: "idle", lastError: null });
    stub.fail = offline();
    await after(30_000);
    await after(2_500);
    expect(calls).toHaveLength(6); // back to the first step
    expect(warnings[0]).toMatchObject({ errName: "TransportError", errCode: "offline" });
  });

  it("waits at least retryAfterMs after a 429, also for a write", async () => {
    const { loop, calls, stub } = setup();
    stub.fail = new TransportError("rate-limited", "slow down", 429, 120_000);
    loop.start();
    await after(5_000);
    expect(loop.state().state).toBe("rate-limited");
    loop.notifyLocalWrite();
    await after(119_999);
    expect(calls).toHaveLength(1);
    await after(1);
    expect(calls).toHaveLength(2);
  });

  it.each([
    ["over-quota", new TransportError("over-quota", "full"), "over-quota", "full"],
    ["a server error", new TransportError("server", "broke"), "error", "broke"],
    ["anything else, by name only", new RangeError("secret words"), "error", "RangeError"],
  ])("names the state for %s", async (_name, error, state, lastError) => {
    const { loop, stub, warnings } = setup();
    stub.fail = error;
    await expect(loop.runNow("sync")).rejects.toBe(error);
    expect(loop.state()).toMatchObject({ state, lastError });
    expect(JSON.stringify(warnings)).not.toContain("secret words");
  });

  it("lets only one cycle run at a time", async () => {
    const { loop, calls, stub } = setup();
    let open = (): void => undefined;
    stub.gate = new Promise<void>((resolve) => (open = resolve));
    loop.start();
    await after(5_000);
    expect(loop.state().state).toBe("syncing");
    const pushed = loop.runNow("push");
    loop.notifyLocalWrite();
    await after(2_000);
    expect(calls).toEqual(["sync"]);
    open();
    await pushed;
    await after(0);
    expect(calls.slice(0, 2)).toEqual(["sync", "push"]);
  });

  it("runs other work after the running cycle, and its failure is not the loop's", async () => {
    const { loop, calls, stub } = setup();
    let open = (): void => undefined;
    stub.gate = new Promise<void>((resolve) => (open = resolve));
    loop.start();
    await after(5_000);
    const work = loop.exclusive(async () => {
      calls.push("work");
      throw new RangeError("made up");
    });
    const outcome = expect(work).rejects.toThrow("made up");
    await after(0);
    expect(calls).toEqual(["sync"]);
    open();
    await outcome;
    expect(calls).toEqual(["sync", "work"]);
    expect(loop.state()).toMatchObject({ state: "idle", lastError: null });
  });

  it("parks after the relay refused this device: no timer and no cycle until asked", async () => {
    const { loop, calls, stub } = setup();
    stub.fail = new DeviceRefusedError("made up refusal");
    loop.start();
    await after(5_000);
    expect(calls).toEqual(["sync"]);
    expect(loop.state()).toMatchObject({ state: "error", lastError: "made up refusal", nextAttemptAt: null });

    loop.notifyLocalWrite();
    await after(3_600_000);
    expect(calls).toEqual(["sync"]);
    expect(vi.getTimerCount()).toBe(0);

    await expect(loop.runNow("sync")).rejects.toThrow("made up refusal");
    expect(calls).toEqual(["sync", "sync"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["the settings change", async (loop: SyncLoop) => loop.reconfigure()],
    ["a cycle asked for succeeds", async (loop: SyncLoop) => void (await loop.runNow("sync"))],
  ])("starts again when %s", async (_name, resume) => {
    const { loop, calls, stub } = setup();
    stub.fail = new DeviceRefusedError("made up refusal");
    loop.start();
    await after(5_000);
    stub.fail = null;
    await resume(loop);
    const before = calls.length;
    await after(30_000);
    expect(calls.length).toBeGreaterThan(before);
  });

  it("runs one kind of cycle on demand and records what moved when", async () => {
    const { loop, stub } = setup({ auto: false });
    stub.summary = { ...NOTHING, pushed: 3, applied: 10, released: 2, rejected: 1, held: 1 };
    loop.start();
    const at = new Date(Date.now()).toISOString();
    expect(await loop.runNow("push")).toEqual({ pushed: 3, pulled: 0, rejected: 0, conflicts: 0 });
    expect(loop.state()).toMatchObject({ lastPushAt: at, lastPullAt: null, nextAttemptAt: null });
    expect(await loop.runNow("pull")).toEqual({ pushed: 0, pulled: 12, rejected: 1, conflicts: 0 });
    expect(await loop.runNow("sync")).toEqual({ pushed: 3, pulled: 12, rejected: 1, conflicts: 0 });
    expect(loop.state().lastPullAt).toBe(at);
  });

  it("previews without touching the state", async () => {
    const { loop, calls, stub } = setup({ auto: false });
    await loop.preview();
    stub.fail = offline();
    await expect(loop.preview()).rejects.toThrow("made up outage");
    expect(calls).toEqual(["preview", "preview"]);
    expect(loop.state()).toMatchObject({ state: "idle", lastPullAt: null, lastError: null });
  });

  it("starts no timer in manual mode or without a relay", async () => {
    const { loop, calls } = setup({ auto: false });
    loop.start();
    loop.notifyLocalWrite();
    await after(3_600_000);
    expect(calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts and stops its timers when the settings change", async () => {
    const { loop, calls, stub } = setup({ auto: false });
    loop.start();
    stub.auto = true;
    loop.reconfigure();
    await after(5_000);
    expect(calls).toEqual(["sync"]);
    stub.auto = false;
    loop.reconfigure();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["pull", "register"] as const)("keeps a pending write through a %s, which pushes nothing", async (kind) => {
    const { loop, calls } = setup({ intervalSeconds: 3_600 });
    loop.start();
    await after(5_000);
    loop.notifyLocalWrite();
    await after(500);
    await (kind === "pull" ? loop.runNow("pull") : loop.register());
    await after(1_500);
    expect(calls.at(-1)).toBe("sync");
    expect(calls.filter((call) => call === "sync")).toHaveLength(2);
  });

  it("drops a pending write once a push has run", async () => {
    const { loop, calls } = setup({ intervalSeconds: 3_600 });
    loop.start();
    await after(5_000);
    loop.notifyLocalWrite();
    await loop.runNow("push");
    await after(10_000);
    expect(calls).toEqual(["sync", "push"]);
  });

  it.each(["pull", "register"] as const)("pushes a write made while failing once a %s gets through", async (kind) => {
    const { loop, calls, stub } = setup({ intervalSeconds: 3_600 });
    stub.fail = offline();
    loop.start();
    await after(5_000);
    loop.notifyLocalWrite();
    stub.fail = null;
    await (kind === "pull" ? loop.runNow("pull") : loop.register());
    await after(2_000);
    expect(calls.at(-1)).toBe("sync");
    expect(calls.filter((call) => call === "sync")).toHaveLength(2);
  });

  it("keeps a write whose push failed for the next success that pushed nothing", async () => {
    const { loop, calls, stub } = setup({ intervalSeconds: 3_600 });
    loop.start();
    await after(5_000);
    loop.notifyLocalWrite();
    stub.fail = offline();
    await after(2_000);
    stub.fail = null;
    await loop.runNow("pull");
    await after(2_000);
    expect(calls).toEqual(["sync", "sync", "pull", "sync"]);
  });

  it("honours the Retry-After of a 429 met by a preview", async () => {
    const { loop, calls, stub } = setup();
    loop.start();
    await after(5_000);
    loop.notifyLocalWrite();
    stub.fail = new TransportError("rate-limited", "slow down", 429, 600_000);
    await expect(loop.preview()).rejects.toThrow("slow down");
    stub.fail = null;
    await after(599_999);
    expect(calls).toEqual(["sync", "preview"]);
    await after(1);
    expect(calls).toEqual(["sync", "preview", "sync"]);
  });

  it.each(["the interval", "a local write"] as const)("re-reads the settings before a cycle for %s", async (trigger) => {
    const { loop, calls, stub } = setup();
    loop.start();
    await after(5_000);
    stub.fileAuto = false;
    if (trigger === "a local write") loop.notifyLocalWrite();
    await after(3_600_000);
    expect(calls).toEqual(["sync"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  /** A 429 with ten minutes of Retry-After, then another failure that names no time. */
  async function limited(): Promise<Setup> {
    const made = setup({ random: 0.1 });
    made.stub.fail = new TransportError("rate-limited", "slow down", 429, 600_000);
    made.loop.start();
    await after(5_000);
    return made;
  }

  it("keeps the relay's deadline when a later run fails for another reason", async () => {
    const { loop, calls, stub } = await limited();
    stub.fail = offline();
    await expect(loop.runNow("push")).rejects.toThrow("made up outage");
    await after(599_999);
    expect(calls).toEqual(["sync", "push"]);
    await after(1);
    expect(calls).toEqual(["sync", "push", "sync"]);
  });

  it("keeps the relay's deadline through a settings change and a push with nothing to send", async () => {
    const { loop, calls, stub } = await limited();
    stub.fail = null;
    await loop.runNow("push");
    loop.reconfigure();
    loop.notifyLocalWrite();
    await after(599_999);
    expect(calls).toEqual(["sync", "push"]);
    await after(1);
    expect(calls).toEqual(["sync", "push", "sync"]);
  });

  it("forgets the relay's deadline once a pull gets through", async () => {
    const { loop, calls, stub } = await limited();
    stub.fail = null;
    await loop.runNow("pull");
    await after(30_000);
    expect(calls).toEqual(["sync", "pull", "sync"]);
  });

  it("stops cleanly: no timer left, the running cycle awaited, nothing after", async () => {
    const { loop, calls, stub } = setup();
    let open = (): void => undefined;
    stub.gate = new Promise<void>((resolve) => (open = resolve));
    loop.start();
    await after(5_000);
    loop.notifyLocalWrite();
    let stopped = false;
    const stopping = loop.stop().then(() => (stopped = true));
    await after(0);
    expect(stopped).toBe(false);
    open();
    await stopping;
    expect(vi.getTimerCount()).toBe(0);
    await expect(loop.runNow("sync")).rejects.toThrow("stopping");
    expect(calls).toEqual(["sync"]);
  });
});
