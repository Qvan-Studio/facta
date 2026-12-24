import type { PullSummary, SyncService } from "../app/sync/index.ts";
import type { LoopSnapshot } from "../app/sync/status.ts";
import { TransportError } from "../core/ports/index.ts";
import { nextDelayMs } from "../core/sync/backoff.ts";
import { SyncUnavailableError } from "./sync-errors.ts";

/*
 * The daemon's one sync loop: when a cycle runs, never two at once, and how long to wait after a
 * failure. Timers, time and randomness are passed in.
 */

const START_DELAY_MS = 5_000;
const WRITE_DEBOUNCE_MS = 2_000;

export type RunKind = "push" | "pull" | "sync";

export interface CycleResult {
  readonly pushed: number;
  readonly pulled: number; // applied from the relay, held ones released included
  readonly rejected: number;
  readonly conflicts: number;
}

export interface SyncLoopDeps {
  /** Throws `SyncUnavailableError` when there is no relay or no sync key. */
  readonly service: () => Pick<SyncService, "registerGroup" | "push" | "pull" | "syncOnce">;
  /** `auto`: auto mode with a relay configured. Read before every timer is set. */
  readonly config: () => { readonly auto: boolean; readonly intervalSeconds: number };
  readonly timers: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
  readonly random: () => number; // [0, 1)
  readonly wallMs: () => number;
  readonly log: { warn(message: string, fields: Record<string, string | number>): void };
}

export interface SyncLoop {
  start(): void;
  /** Resolves once the running cycle has ended; no cycle starts after. */
  stop(): Promise<void>;
  runNow(kind: RunKind): Promise<CycleResult>;
  register(): Promise<"registered" | "already-registered">;
  /** A dry-run pull: writes nothing and leaves the loop's state alone. */
  preview(): Promise<PullSummary>;
  notifyLocalWrite(): void;
  /** The settings changed. */
  reconfigure(): void;
  state(): LoopSnapshot;
}

async function runKind(service: ReturnType<SyncLoopDeps["service"]>, kind: RunKind): Promise<CycleResult> {
  await service.registerGroup(); // no-op once done; without it nothing is pushed or pulled
  if (kind === "push") {
    const { pushed, conflicts } = await service.push();
    return { pushed, conflicts, pulled: 0, rejected: 0 };
  }
  if (kind === "pull") {
    const { applied, released, rejected } = await service.pull();
    return { pushed: 0, conflicts: 0, pulled: applied + released, rejected };
  }
  const { pushed, conflicts, applied, released, rejected } = await service.syncOnce();
  return { pushed, conflicts, pulled: applied + released, rejected };
}

/** Our own messages only: another error's could quote what it was working on. */
const describe = (error: unknown): string => {
  if (error instanceof TransportError || error instanceof SyncUnavailableError) return error.message;
  return error instanceof Error ? error.name : "unknown error";
};

const stateFor = (error: unknown): LoopSnapshot["state"] => {
  const kind = error instanceof TransportError ? error.kind : null;
  return kind === "offline" || kind === "rate-limited" || kind === "over-quota" ? kind : "error";
};

export function createSyncLoop(deps: SyncLoopDeps): SyncLoop {
  let started = false;
  let stopped = false;
  let failures = 0;
  let retryAt = 0;
  let tail: Promise<unknown> = Promise.resolve();
  let periodic: unknown = null;
  let debounce: unknown = null;
  let nextAt: number | null = null;
  let snapshot: Omit<LoopSnapshot, "nextAttemptAt"> = { state: "idle", lastPushAt: null, lastPullAt: null, lastError: null };

  const locked = <T>(run: () => Promise<T>): Promise<T> => {
    const next = tail.then(() => {
      if (stopped) throw new SyncUnavailableError("the Facta daemon is stopping");
      return run();
    });
    tail = next.catch(() => undefined);
    return next;
  };

  const clearDebounce = (): void => {
    if (debounce !== null) deps.timers.clear(debounce);
    debounce = null;
  };
  const clearTimers = (): void => {
    clearDebounce();
    if (periodic !== null) deps.timers.clear(periodic);
    periodic = null;
    nextAt = null;
  };
  /** A timer's cycle. Its failure is already recorded in the state. */
  const tick = (): void => void locked(async () => (deps.config().auto ? cycle("sync") : undefined)).catch(() => undefined);

  const schedule = (delayMs?: number): void => {
    if (periodic !== null) deps.timers.clear(periodic);
    periodic = null;
    nextAt = null;
    const { auto, intervalSeconds } = deps.config();
    if (!started || stopped || !auto) return;
    const delay = delayMs ?? (failures > 0 ? Math.max(0, retryAt - deps.wallMs()) : intervalSeconds * 1000);
    nextAt = deps.wallMs() + delay;
    periodic = deps.timers.set(tick, delay);
  };

  function succeeded(kind: RunKind): void {
    failures = 0;
    const at = new Date(deps.wallMs()).toISOString();
    snapshot = {
      state: "idle",
      lastError: null,
      lastPushAt: kind === "pull" ? snapshot.lastPushAt : at,
      lastPullAt: kind === "push" ? snapshot.lastPullAt : at,
    };
  }

  function failed(error: unknown): void {
    failures += 1;
    const retryAfter = error instanceof TransportError ? error.retryAfterMs : undefined;
    retryAt = deps.wallMs() + nextDelayMs(failures, deps.random(), retryAfter);
    clearDebounce(); // a write must not cut the wait short
    snapshot = { ...snapshot, state: stateFor(error), lastError: describe(error) };
    const errName = error instanceof Error ? error.name : "unknown";
    const errCode = error instanceof TransportError ? error.kind : "none";
    deps.log.warn("sync failed", { errName, errCode, failures });
  }

  /** `run` with the failure bookkeeping; only under the lock. */
  async function tracked<T>(run: () => Promise<T>, onSuccess: () => void): Promise<T> {
    clearTimers();
    snapshot = { ...snapshot, state: "syncing" };
    try {
      const result = await run();
      onSuccess();
      return result;
    } catch (error) {
      failed(error);
      throw error;
    } finally {
      schedule();
    }
  }

  const cycle = (kind: RunKind): Promise<CycleResult> =>
    tracked(() => runKind(deps.service(), kind), () => succeeded(kind));

  return {
    start() {
      started = true;
      schedule(START_DELAY_MS);
    },
    async stop() {
      stopped = true;
      clearTimers();
      await tail;
    },
    runNow: (kind) => locked(() => cycle(kind)),
    register: () =>
      locked(() =>
        tracked(
          () => deps.service().registerGroup(),
          () => {
            failures = 0;
            snapshot = { ...snapshot, state: "idle", lastError: null };
          },
        ),
      ),
    preview: () => locked(() => deps.service().pull({ dryRun: true })),
    notifyLocalWrite() {
      if (!started || stopped || failures > 0 || !deps.config().auto) return;
      clearDebounce();
      debounce = deps.timers.set(tick, WRITE_DEBOUNCE_MS);
    },
    reconfigure() {
      failures = 0;
      clearTimers();
      if (snapshot.state !== "syncing") snapshot = { ...snapshot, state: "idle", lastError: null };
      schedule(START_DELAY_MS);
    },
    state: () => ({ ...snapshot, nextAttemptAt: nextAt === null ? null : new Date(nextAt).toISOString() }),
  };
}
