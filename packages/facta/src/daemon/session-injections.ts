/*
 * Which memory ids each session has already been shown. In memory and per device: after a daemon
 * restart a memory can be injected once more into a running session.
 */

export interface SessionInjections {
  get(sessionId: string): ReadonlySet<string>;
  add(sessionId: string, ids: readonly string[]): void;
  reset(sessionId: string, ids: readonly string[]): void;
}

export interface SessionInjectionsOptions {
  maxSessions?: number;
  ttlMs?: number; // since the session's last write
  now?: () => number;
}

const MAX_SESSIONS = 500;
const TTL_MS = 12 * 60 * 60 * 1000;

interface Entry {
  readonly ids: ReadonlySet<string>;
  readonly at: number;
}

export function createSessionInjections(opts: SessionInjectionsOptions = {}): SessionInjections {
  const maxSessions = opts.maxSessions ?? MAX_SESSIONS;
  const ttlMs = opts.ttlMs ?? TTL_MS;
  const now = opts.now ?? Date.now;
  const sessions = new Map<string, Entry>(); // insertion order is write order

  function get(sessionId: string): ReadonlySet<string> {
    const entry = sessions.get(sessionId);
    return entry === undefined || now() - entry.at >= ttlMs ? new Set() : entry.ids;
  }

  function reset(sessionId: string, ids: readonly string[]): void {
    sessions.delete(sessionId);
    sessions.set(sessionId, { ids: new Set(ids), at: now() });
    for (const oldest of sessions.keys()) {
      if (sessions.size <= maxSessions) break;
      sessions.delete(oldest);
    }
  }

  return { get, reset, add: (sessionId, ids) => reset(sessionId, [...get(sessionId), ...ids]) };
}
