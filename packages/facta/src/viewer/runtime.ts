import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { AuthStrategy } from "../daemon/http/router.ts";
import type { ViewerAssets } from "./assets.ts";
import { createLaunchCodes, type LaunchCodes } from "./launch-codes.ts";
import { headersForUrl } from "./security-headers.ts";
import { createViewerSessions, sessionOf, type ViewerSessions } from "./sessions.ts";

/* The viewer's state in one daemon, built by `daemon/wire.ts`. */

export interface ViewerRuntime {
  readonly launchCodes: LaunchCodes;
  readonly sessions: ViewerSessions;
  readonly assets: ViewerAssets;
  readonly auth: AuthStrategy;
  now(): number;
  /** A new single-use URL for the page on `port`. */
  launch(port: number): { url: string; expiresAt: string };
  /** Puts the viewer's headers on the response to a request under /viewer. */
  applyHeaders(url: string, res: ServerResponse): void;
}

const sha256 = (bytes: Uint8Array): Uint8Array => createHash("sha256").update(bytes).digest();

export function createViewerRuntime(opts: {
  now: () => number;
  randomBytes: (n: number) => Uint8Array;
  assets: ViewerAssets;
}): ViewerRuntime {
  const { now, randomBytes, assets } = opts;
  const launchCodes = createLaunchCodes(randomBytes, sha256);
  const sessions = createViewerSessions(randomBytes, sha256);
  const auth: AuthStrategy = {
    kind: "session",
    check: async (req) => sessionOf({ sessions, now }, req.headers.cookie, req.socket.localPort ?? 0) !== null,
  };
  return {
    launchCodes,
    sessions,
    assets,
    auth,
    now,
    launch(port) {
      const { code, expiresAt } = launchCodes.issue(now());
      // 127.0.0.1, never localhost: that may resolve to ::1, where nothing listens.
      return { url: `http://127.0.0.1:${port}/viewer#code=${code}`, expiresAt: new Date(expiresAt).toISOString() };
    },
    applyHeaders(url, res) {
      for (const [name, value] of Object.entries(headersForUrl(url) ?? {})) res.setHeader(name, value);
    },
  };
}
