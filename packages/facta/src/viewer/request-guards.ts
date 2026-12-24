import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { HttpFailure } from "../daemon/http/guards.ts";

/*
 * The viewer's own checks, on top of the daemon's Host and Origin guards. Each returns null when
 * the request passes, else the failure to send, with a fixed message.
 */

const forbidden = (code: string, message: string): HttpFailure => ({ status: 403, code, message });

/** Browsers say where a request came from; other clients send nothing and are left to the other checks. */
export function checkFetchMetadata(headers: IncomingHttpHeaders, { api }: { api: boolean }): HttpFailure | null {
  const site = headers["sec-fetch-site"];
  // `none` is a typed address or `facta viewer` opening the page: never how the page calls the API.
  if (site === undefined || site === "same-origin" || (!api && site === "none")) return null;
  return forbidden("cross_site", "Cross-site requests are not allowed");
}

/** For POSTs: Origin must be there and be the origin of the address the request was sent to. */
export function requireOwnOrigin(headers: IncomingHttpHeaders, port: number): HttpFailure | null {
  const host = headers.host?.toLowerCase();
  const own = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (host !== undefined && own.includes(host) && headers.origin?.toLowerCase() === `http://${host}`) return null;
  return forbidden("bad_origin", "Origin is not allowed");
}

const sha256 = (text: string): Buffer => createHash("sha256").update(text).digest();

export function requireCsrf(headers: IncomingHttpHeaders, session: { readonly csrfToken: string }): HttpFailure | null {
  const sent = headers["x-facta-csrf"];
  if (typeof sent === "string" && timingSafeEqual(sha256(sent), sha256(session.csrfToken))) return null;
  return forbidden("bad_csrf", "A valid X-Facta-CSRF header is required");
}
