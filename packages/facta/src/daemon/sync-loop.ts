import type { PullSummary, SyncService } from "../app/sync/index.ts";
import { DeviceRefusedError } from "../app/sync/refused.ts";
import { RelayChangeError } from "../app/sync/relay-origin.ts";
import type { LoopSnapshot } from "../app/sync/status.ts";
import type { RegisterOptions } from "../app/sync/types.ts";
import { TransportError } from "../core/ports/index.ts";
import { nextDelayMs } from "../core/sync/backoff.ts";
import { SyncUnavailableError } from "./sync-errors.ts";

/*
 * The daemon's one sync loop: when a cycle runs, never two at once, and how long to wait after a
 * failure. Timers, time and randomness are passed in.
 */

const START_DELAY_MS = 5_000;
const WRITE_DEBOUNCE_MS = 2_000;

export type RunKind = "push" | "pull" | "sync" | "resync";

export interface CycleResult {
  readonly pushed: number;
  readonly pulled: number; // applied from the relay, held ones released included
  readonly rejected: number;
  readonly conflicts: number;
}

export interface SyncLoopDeps {
  /** Throws `SyncUnavailableError` when there is no relay or no sync key. */
  readonly service: () => Pick<SyncService, "registerGroup" | "push" | "pull" | "syncOnce">;
  /** Re-reads config.json before a cycle of the loop's own. Never rejects: a bad file changes nothing. */
  readonly refresh: () => Promise<void>;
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
  register(options?: RegisterOptions): Promise<"registered" | "already-registered">;
  /** Other work that must not overlap a cycle. Its outcome says nothing about the loop. */
  exclusive<T>(run: () => Promise<T>): Promise<T>;
  /** A dry-run pull: writes nothing and leaves the loop's state alone, a Retry-After apart. */
  preview(): Promise<PullSummary>;
  notifyLocalWrite(): void;
  /** True while a cycle that pulls is running (a dry run writes nothing and does not count). */
  isPulling(): boolean;
  /** How many such cycles have started. */
  pullsStarted(): number;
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
  const { pushed, conflicts, applied, released, rejected } = await service.syncOnce({ resync: kind === "resync" });
  return { pushed, conflicts, pulled: applied + released, rejected };
}

/** Our own messages only: another error's could quote what it was working on. */
const describe = (error: unknown): string => {
  const ours = [TransportError, SyncUnavailableError, RelayChangeError].some((type) => error instanceof type);
  if (ours) return (error as Error).message;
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
  let parked = false; // the relay refused this device: nothing runs on its own until that changes
  let retryAt = 0;
  let notBefore = 0; // the relay's own Retry-After; other failures and settings never shorten it
  let tail: Promise<unknown> = Promise.resolve();
  let periodic: unknown = null;
  let debounce: unknown = null;
  let unpushed = false; // a local write that no push has taken yet
  let pulling = false;
  let pulls = 0;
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
  const clearPeriodic = (): void => {
    if (periodic !== null) deps.timers.clear(periodic);
    periodic = null;
    nextAt = null;
  };
  const clearTimers = (): void => {
    clearDebounce();
    clearPeriodic();
  };
  /** A timer's cycle. Its failure is already recorded in the state. */
  const tick = (): void =>
    void locked(async () => {
      await deps.refresh();
      return deps.config().auto ? cycle("sync") : undefined;
    }).catch(() => undefined);

  const schedule = (delayMs?: number): void => {
    clearPeriodic();
    const { auto, intervalSeconds } = deps.config();
    if (!started || stopped || parked || !auto) return;
    const wanted = delayMs ?? (failures > 0 ? retryAt - deps.wallMs() : intervalSeconds * 1000);
    const delay = Math.max(0, wanted, notBefore - deps.wallMs());
    nextAt = deps.wallMs() + delay;
    periodic = deps.timers.set(tick, delay);
  };

  const armDebounce = (): void => {
    clearDebounce();
    if (parked) return;
    const fire = (): void => {
      debounce = null;
      tick();
    };
    debounce = deps.timers.set(fire, Math.max(WRITE_DEBOUNCE_MS, notBefore - deps.wallMs()));
  };
  /** After a success: a write that waited out a failure gets its short delay back. */
  const resumeWrites = (): void => {
    if (unpushed && debounce === null && started && !stopped && deps.config().auto) armDebounce();
  };

  /** The relay's own Retry-After, from any request. */
  const holdFor = (error: unknown): void => {
    const retryAfter = error instanceof TransportError ? error.retryAfterMs : undefined;
    if (retryAfter !== undefined) notBefore = Math.max(notBefore, deps.wallMs() + retryAfter);
  };

  function succeeded(kind: RunKind): void {
    failures = 0;
    parked = false;
    if (kind !== "push") notBefore = 0; // a push with nothing to send never asked the relay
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
    parked = error instanceof DeviceRefusedError;
    holdFor(error);
    retryAt = deps.wallMs() + nextDelayMs(failures, deps.random());
    clearDebounce(); // a write must not cut the wait short
    snapshot = { ...snapshot, state: stateFor(error), lastError: describe(error) };
    const errName = error instanceof Error ? error.name : "unknown";
    const errCode = error instanceof TransportError ? error.kind : "none";
    deps.log.warn("sync failed", { errName, errCode, failures });
  }

  /** `run` with the failure bookkeeping; only under the lock. */
  async function tracked<T>(run: () => Promise<T>, onSuccess: () => void, pushes: boolean): Promise<T> {
    // A run that pushes nothing leaves a written op waiting, so its debounce stays.
    const waiting = unpushed;
    if (pushes) {
      clearDebounce();
      unpushed = false;
    }
    clearPeriodic();
    snapshot = { ...snapshot, state: "syncing" };
    try {
      const result = await run();
      onSuccess();
      resumeWrites();
      return result;
    } catch (error) {
      if (pushes) unpushed ||= waiting;
      failed(error);
      throw error;
    } finally {
      schedule();
    }
  }

  async function run(kind: RunKind): Promise<CycleResult> {
    pulling = kind !== "push";
    if (pulling) pulls += 1;
    try {
      return await runKind(deps.service(), kind);
    } finally {
      pulling = false;
    }
  }

  const cycle = (kind: RunKind): Promise<CycleResult> =>
    tracked(() => run(kind), () => succeeded(kind), kind !== "pull");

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
    exclusive: locked,
    register: (options) =>
      locked(() =>
        tracked(
          () => deps.service().registerGroup(options),
          () => {
            failures = 0;
            parked = false;
            snapshot = { ...snapshot, state: "idle", lastError: null };
          },
          false,
        ),
      ),
    preview: () =>
      locked(async () => {
        try {
          return await deps.service().pull({ dryRun: true });
        } catch (error) {
          holdFor(error);
          if (notBefore > deps.wallMs()) {
            clearDebounce();
            schedule();
          }
          throw error;
        }
      }),
    isPulling: () => pulling,
    pullsStarted: () => pulls,
    notifyLocalWrite() {
      if (!started || stopped || !deps.config().auto) return;
      unpushed = true;
      if (!parked && failures === 0 && deps.wallMs() >= notBefore) armDebounce();
    },
    reconfigure() {
      failures = 0;
      parked = false;
      clearTimers();
      if (snapshot.state !== "syncing") snapshot = { ...snapshot, state: "idle", lastError: null };
      schedule(START_DELAY_MS);
    },
    state: () => ({ ...snapshot, nextAttemptAt: nextAt === null ? null : new Date(nextAt).toISOString() }),
  };
}
