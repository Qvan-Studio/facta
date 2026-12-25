import { runNextExtractionJob, type ExtractSessionDeps } from "../../app/extract-session.ts";

/* Runs extraction jobs one at a time until the daemon's shutdown signal. */

const IDLE_MS = 30_000;
const HOUSEKEEPING_EVERY_MS = 86_400_000;
export const HOUSEKEEPING_RETENTION_MS = 30 * 86_400_000;

export interface ExtractionWorker {
  /** Call when a job may be due now. */
  wake(): void;
  /** Resolves once the signal aborted and the job in progress let go. */
  readonly done: Promise<void>;
}

interface Alarm {
  wake(): void;
  /** Resolves after `ms`, on `wake()` (also one that came before) or on abort. */
  sleep(ms: number): Promise<void>;
}

function createAlarm(signal: AbortSignal): Alarm {
  let woken = false;
  let ring: (() => void) | null = null;
  signal.addEventListener("abort", () => ring?.(), { once: true });
  return {
    wake() {
      woken = true;
      ring?.();
    },
    sleep(ms) {
      if (woken || signal.aborted) {
        woken = false;
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          ring = null;
          woken = false;
          resolve();
        };
        const timer = setTimeout(done, ms);
        ring = done;
      });
    },
  };
}

async function loop(deps: ExtractSessionDeps, signal: AbortSignal, alarm: Alarm): Promise<void> {
  let cleanedAt: number | null = null;
  let requeued = false;
  while (!signal.aborted) {
    try {
      if (!requeued) {
        await deps.queue.resetRunning(deps.now());
        requeued = true;
      }
      if (cleanedAt === null || deps.now() - cleanedAt >= HOUSEKEEPING_EVERY_MS) {
        await deps.queue.deleteFinishedBefore(deps.now() - HOUSEKEEPING_RETENTION_MS);
        cleanedAt = deps.now();
      }
      if ((await runNextExtractionJob(deps, signal)) !== "idle") continue;
    } catch (error) {
      deps.log("worker_error", { errName: error instanceof Error ? error.name : "unknown" });
      // Jobs run one at a time, so one still marked running now is one whose result was not written.
      requeued = false;
    }
    await alarm.sleep(IDLE_MS);
  }
}

export function startExtractionWorker(deps: ExtractSessionDeps, signal: AbortSignal): ExtractionWorker {
  const alarm = createAlarm(signal);
  return { wake: alarm.wake, done: loop(deps, signal, alarm) };
}
