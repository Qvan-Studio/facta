/* Fixed one-minute windows, in memory: a restart forgets them. */
const WINDOW_MS = 60_000;

export interface RateLimiter {
  /** Undefined when the request is allowed, else whole seconds until the window ends. */
  take(key: string): number | undefined;
  prune(): void;
}

export function createRateLimiter(limit: number, now: () => number): RateLimiter {
  const windows = new Map<string, { start: number; count: number }>();
  const expired = (start: number): boolean => now() - start >= WINDOW_MS;
  return {
    take(key) {
      const current = windows.get(key);
      const window = current === undefined || expired(current.start) ? { start: now(), count: 0 } : current;
      if (window.count >= limit) return Math.max(1, Math.ceil((window.start + WINDOW_MS - now()) / 1000));
      windows.set(key, { start: window.start, count: window.count + 1 });
      return undefined;
    },
    prune() {
      for (const [key, window] of windows) if (expired(window.start)) windows.delete(key);
    },
  };
}
