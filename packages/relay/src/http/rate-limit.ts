/* Fixed one-minute windows, in memory: a restart forgets them. */
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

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

/*
 * The address the per-IP limits count by. With `trustProxy`, the first x-forwarded-for entry: that
 * is the caller's own choice unless the proxy overwrites the header, so the proxy must. A value
 * that is no IP address is ignored, so it cannot become a key of any length.
 */
export function clientAddress(req: IncomingMessage, trustProxy: boolean): string {
  const header = trustProxy ? req.headers["x-forwarded-for"] : undefined;
  const first = typeof header === "string" ? (header.split(",")[0] ?? "").trim() : "";
  return isIP(first) === 0 ? (req.socket.remoteAddress ?? "") : first;
}
