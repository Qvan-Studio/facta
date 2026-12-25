import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createViewerSessions,
  MAX_SESSIONS,
  SESSION_IDLE_MS,
  SESSION_MAX_AGE_MS,
  sessionCookieName,
} from "../../src/viewer/sessions.ts";

const sha256 = (bytes: Uint8Array): Uint8Array => createHash("sha256").update(bytes).digest();
const make = () => createViewerSessions(randomBytes, sha256);
const NOW = 1_000_000;
const MINUTE = 60_000;

describe("viewer sessions", () => {
  it("creates distinct 43-character ids and CSRF tokens", () => {
    const { sessionId, csrfToken } = make().create(NOW);
    expect(sessionId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(csrfToken).not.toBe(sessionId);
  });

  it("does not know an id it never made", () => {
    const sessions = make();
    sessions.create(NOW);
    expect(sessions.touch("A".repeat(43), NOW)).toBeNull();
  });

  it("expires after 30 idle minutes, and use keeps it alive", () => {
    const sessions = make();
    const { sessionId } = sessions.create(NOW);
    expect(SESSION_IDLE_MS).toBe(30 * MINUTE);
    expect(sessions.touch(sessionId, NOW + 29 * MINUTE)).not.toBeNull();
    expect(sessions.touch(sessionId, NOW + 58 * MINUTE)).not.toBeNull();
    expect(sessions.touch(sessionId, NOW + 88 * MINUTE)).toBeNull();
  });

  it("expires 8 hours after it was made however busy it is", () => {
    const sessions = make();
    const { sessionId } = sessions.create(NOW);
    expect(SESSION_MAX_AGE_MS).toBe(8 * 60 * MINUTE);
    for (let at = 20 * MINUTE; at < SESSION_MAX_AGE_MS; at += 20 * MINUTE) {
      expect(sessions.touch(sessionId, NOW + at)).not.toBeNull();
    }
    expect(sessions.touch(sessionId, NOW + SESSION_MAX_AGE_MS)).toBeNull();
  });

  it("returns a new object on touch and leaves the one a caller holds alone", () => {
    const sessions = make();
    const { sessionId, csrfToken } = sessions.create(NOW);
    const first = sessions.touch(sessionId, NOW + 1);
    const second = sessions.touch(sessionId, NOW + 2);
    expect(first).toEqual({ csrfToken, createdAt: NOW, lastSeenAt: NOW + 1 });
    expect(second).toEqual({ csrfToken, createdAt: NOW, lastSeenAt: NOW + 2 });
  });

  it("evicts the oldest at the ninth session", () => {
    const sessions = make();
    const ids = Array.from({ length: MAX_SESSIONS + 1 }, () => sessions.create(NOW).sessionId);
    expect(MAX_SESSIONS).toBe(8);
    expect(sessions.touch(ids[0] ?? "", NOW)).toBeNull();
    expect(ids.slice(1).every((id) => sessions.touch(id, NOW) !== null)).toBe(true);
  });

  it("forgets a destroyed session", () => {
    const sessions = make();
    const { sessionId } = sessions.create(NOW);
    sessions.destroy(sessionId);
    expect(sessions.touch(sessionId, NOW)).toBeNull();
  });

  it("names the cookie after the port", () => {
    expect(sessionCookieName(4711)).toBe("facta_viewer_4711");
  });
});
