/*
 * Viewer sessions, in memory only: a daemon restart logs the viewer out, on purpose. Ids are
 * looked up by their SHA-256, so a lookup's timing says nothing about an id.
 */

export const SESSION_IDLE_MS = 30 * 60_000;
export const SESSION_MAX_AGE_MS = 8 * 3_600_000; // the cookie's Max-Age
export const MAX_SESSIONS = 8;
const SECRET_BYTES = 32;

/** Cookies are not isolated by port, so the name carries it: two daemons keep their own session. */
export function sessionCookieName(port: number): string {
  return `facta_viewer_${port}`;
}

export interface ViewerSession {
  readonly csrfToken: string;
  readonly createdAt: number;
  readonly lastSeenAt: number;
}

export interface ViewerSessions {
  create(now: number): { sessionId: string; csrfToken: string };
  /** The session with its last use moved to `now`, or null when it is unknown or has expired. */
  touch(sessionId: string, now: number): ViewerSession | null;
  destroy(sessionId: string): void;
}

const isExpired = (session: ViewerSession, now: number): boolean =>
  now - session.lastSeenAt >= SESSION_IDLE_MS || now - session.createdAt >= SESSION_MAX_AGE_MS;

export function createViewerSessions(
  randomBytes: (n: number) => Uint8Array,
  sha256: (b: Uint8Array) => Uint8Array,
): ViewerSessions {
  /** Hash of the id to the session; insertion order is creation order. */
  const sessions = new Map<string, ViewerSession>();
  const keyOf = (sessionId: string): string => Buffer.from(sha256(Buffer.from(sessionId))).toString("base64url");
  const secret = (): string => Buffer.from(randomBytes(SECRET_BYTES)).toString("base64url");

  return {
    create(now) {
      const sessionId = secret();
      const csrfToken = secret();
      sessions.set(keyOf(sessionId), { csrfToken, createdAt: now, lastSeenAt: now });
      const oldest = sessions.keys().next().value;
      if (sessions.size > MAX_SESSIONS && oldest !== undefined) sessions.delete(oldest);
      return { sessionId, csrfToken };
    },
    touch(sessionId, now) {
      const key = keyOf(sessionId);
      const session = sessions.get(key);
      if (session === undefined) return null;
      if (isExpired(session, now)) {
        sessions.delete(key);
        return null;
      }
      const touched = { ...session, lastSeenAt: now };
      sessions.set(key, touched);
      return touched;
    },
    destroy(sessionId) {
      sessions.delete(keyOf(sessionId));
    },
  };
}

/** The values of the cookie `name`: another local server can set one of the same name on this host. */
function cookieValues(cookie: string, name: string): string[] {
  return cookie
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${name}=`))
    .map((pair) => pair.slice(name.length + 1));
}

/** The live session the request's cookie header names, or null. Using it keeps it alive. */
export function sessionOf(
  viewer: { readonly sessions: ViewerSessions; now(): number },
  cookie: string | undefined,
  port: number,
): { sessionId: string; session: ViewerSession } | null {
  for (const sessionId of cookieValues(cookie ?? "", sessionCookieName(port))) {
    const session = viewer.sessions.touch(sessionId, viewer.now());
    if (session !== null) return { sessionId, session };
  }
  return null;
}
