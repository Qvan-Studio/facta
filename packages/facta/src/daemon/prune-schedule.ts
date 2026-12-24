import type { OpenLogGate } from "../app/deps.ts";
import { LAST_PRUNE_AT, type RetentionService } from "../app/retention.ts";
import type { Store } from "../core/ports/index.ts";

/*
 * When the daemon prunes: 10 minutes after start if the last run is older than 20 h, then every
 * 24 h plus up to an hour of jitter. Prune is local, so it runs in every sync mode. The next
 * timer is set only once a run has ended, so two never overlap. While the log gate is shut the run
 * waits and is tried again 10 minutes later. Timers, time and randomness are passed in.
 */

const HOUR_MS = 3_600_000;
const START_DELAY_MS = 10 * 60_000;
const FRESH_MS = 20 * HOUR_MS;
const INTERVAL_MS = 24 * HOUR_MS;
const JITTER_MS = HOUR_MS;

export interface PruneScheduleDeps {
  /** Emits the Expire and Trim ops. */
  readonly prune: () => Promise<unknown>;
  readonly retention: Pick<RetentionService, "sweepExpired">;
  /** Shut while the log is not caught up; the whole run then waits. */
  readonly logGate: OpenLogGate;
  /** Does nothing outside auto mode. */
  readonly syncLoop: { notifyLocalWrite(): void };
  readonly store: Store;
  readonly timers: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
  readonly random: () => number; // [0, 1)
  readonly wallMs: () => number;
  readonly log: { warn(message: string, fields: Record<string, string>): void };
}

export interface PruneSchedule {
  start(): void;
  /** Resolves once a running prune has ended; none starts after. */
  stop(): Promise<void>;
}

async function isDue({ store, wallMs }: PruneScheduleDeps): Promise<boolean> {
  const last = await store.sync.getValue(LAST_PRUNE_AT);
  return last === undefined || wallMs() - Number(last) >= FRESH_MS;
}

/** False: the log gate was shut, or shut during the run, so the run is still owed. */
async function runOnce({ prune, retention, store, syncLoop, wallMs, logGate }: PruneScheduleDeps): Promise<boolean> {
  const open = await logGate();
  if (!(await store.transact(open))) return false;
  await prune();
  await retention.sweepExpired();
  const at = String(wallMs());
  const finished = await store.transact((tx) => {
    if (!open(tx)) return false;
    tx.sync.setValue(LAST_PRUNE_AT, at);
    return true;
  });
  syncLoop.notifyLocalWrite();
  return finished;
}

export function createPruneSchedule(deps: PruneScheduleDeps): PruneSchedule {
  let timer: unknown = null;
  let running: Promise<void> = Promise.resolve();
  let stopped = false;

  const schedule = (delayMs: number, first: boolean): void => {
    if (!stopped) timer = deps.timers.set(() => tick(first), delayMs);
  };
  const nextDay = (): void => schedule(INTERVAL_MS + Math.floor(deps.random() * JITTER_MS), false);
  /** Only the first run asks how old the last one is. A run that had to wait is soon asked again. */
  const tick = (first: boolean): void => {
    running = (async () => (!first || (await isDue(deps)) ? runOnce(deps) : true))().then(
      (done) => (done ? nextDay() : schedule(START_DELAY_MS, false)),
      (error: unknown) => {
        deps.log.warn("prune failed", { errName: error instanceof Error ? error.name : "unknown" });
        nextDay();
      },
    );
  };

  return {
    start: () => schedule(START_DELAY_MS, true),
    async stop() {
      stopped = true;
      if (timer !== null) deps.timers.clear(timer);
      await running;
    },
  };
}
