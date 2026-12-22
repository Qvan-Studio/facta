import { EMBED_BATCH_SIZE, EMBED_IDLE_MS, EMBED_MAX_BACKOFF_MS } from "./limits.ts";
import type { Logger } from "./log.ts";

export interface EmbedWorker {
  /** Wakes an idle worker; call after every successful write. A no-op after `stop()`. */
  kick(): void;
  /** Lets the batch in progress finish, then resolves. The queue is durable in the database. */
  stop(): Promise<void>;
}

export interface EmbedWorkerOptions {
  batchSize?: number;
  idleMs?: number;
  maxBackoffMs?: number;
}

const BACKOFF_BASE_MS = 1000;

/** One batch at a time; loops while rows remain, else waits `idleMs` or a kick. On an error it
 *  logs `err.name` only (the message could hold user text) and backs off 1 s, 2 s, 4 s ... */
export function startEmbedWorker(
  run: (limit: number) => Promise<{ embedded: number; remaining: number }>,
  log: Logger,
  opts: EmbedWorkerOptions = {},
): EmbedWorker {
  const batchSize = opts.batchSize ?? EMBED_BATCH_SIZE;
  const idleMs = opts.idleMs ?? EMBED_IDLE_MS;
  const maxBackoffMs = opts.maxBackoffMs ?? EMBED_MAX_BACKOFF_MS;
  let stopped = false;
  let kicked = false;
  let wake: (() => void) | null = null;

  function sleep(ms: number, kickable: boolean): Promise<void> {
    if (stopped || (kickable && kicked)) {
      kicked = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        wake = null;
        kicked = false;
        resolve();
      };
      const timer = setTimeout(done, ms);
      wake = kickable ? done : () => (stopped ? done() : undefined);
    });
  }

  async function loop(): Promise<void> {
    let failures = 0;
    while (!stopped) {
      try {
        const { remaining } = await run(batchSize);
        failures = 0;
        if (remaining > 0 && !stopped) continue;
        await sleep(idleMs, true);
      } catch (error) {
        failures++;
        log.warn("embed batch failed", { errName: error instanceof Error ? error.name : "unknown", failures });
        await sleep(Math.min(BACKOFF_BASE_MS * 2 ** (failures - 1), maxBackoffMs), false);
      }
    }
  }

  const running = loop();
  return {
    kick() {
      if (stopped) return;
      kicked = true;
      wake?.();
    },
    async stop() {
      stopped = true;
      wake?.();
      await running;
    },
  };
}
