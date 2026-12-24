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

/** The eight 16-bit groups of an IPv6 address, however it was written. */
function ipv6Groups(address: string): number[] {
  // URL writes every IPv6 address the same way: in hex, with one "::" for the longest run of zeros.
  const [head = "", tail = ""] = new URL(`http://[${address}]`).hostname.slice(1, -1).split("::");
  const groups = (part: string): number[] => (part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16)));
  const left = groups(head);
  const right = groups(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/** An IPv4 address, also when written as `::ffff:a.b.c.d`; an IPv6 one by its /64, which one host has. */
function keyOf(address: string): string {
  if (isIP(address) !== 6) return address;
  const groups = ipv6Groups(address);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return groups.slice(6).flatMap((group) => [group >> 8, group & 0xff]).join(".");
  }
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

/*
 * What the per-address limits count by. With `trustProxy`, the last x-forwarded-for entry: the one
 * the proxy nearest to the relay added. Earlier ones are whatever the client sent. An entry that is
 * no IP address is ignored, and so is one with a zone id, which is free text of any length.
 */
export function clientAddress(req: IncomingMessage, trustProxy: boolean): string {
  const header = trustProxy ? req.headers["x-forwarded-for"] : undefined;
  const last = typeof header === "string" ? (header.split(",").at(-1) ?? "").trim() : "";
  const usable = isIP(last) !== 0 && !last.includes("%");
  // A link-local socket address names its interface after "%".
  return keyOf(usable ? last : ((req.socket.remoteAddress ?? "").split("%")[0] ?? ""));
}
