import type { z } from "zod";
import type { RouteContext } from "../daemon/http/routes/context.ts";
import type { RouteDef, RouteRequest, RouteResponse } from "../daemon/http/router.ts";
import { MAX_BODY_BYTES } from "./api-schemas.ts";
import { checkFetchMetadata, requireCsrf, requireOwnOrigin } from "./request-guards.ts";
import { sessionOf, type ViewerSession } from "./sessions.ts";

/* What the viewer's API routes share. */

export const refuse = (status: number, code: string, message: string): RouteResponse => ({
  status,
  json: { error: { code, message } },
});

/**
 * A route behind the session: fetch metadata is checked before auth, and a POST needs an own
 * Origin and the session's CSRF token before its handler runs.
 */
export function apiRoute<S extends z.ZodType>(
  ctx: RouteContext,
  method: "GET" | "POST",
  path: string,
  body: S | undefined,
  handle: (req: RouteRequest<z.infer<S>>, session: ViewerSession) => Promise<RouteResponse>,
): RouteDef {
  return {
    method,
    path,
    auth: "session",
    maxBodyBytes: MAX_BODY_BYTES,
    ...(body === undefined ? {} : { body }),
    guard: (headers) => checkFetchMetadata(headers, { api: true }),
    async handler(req) {
      const found = sessionOf(ctx.runtime.viewer, req.headers.cookie, req.localPort);
      if (found === null) return refuse(401, "unauthorized", "The viewer session has ended");
      if (method === "POST") {
        const refused = requireOwnOrigin(req.headers, req.localPort) ?? requireCsrf(req.headers, found.session);
        if (refused !== null) return refuse(refused.status, refused.code, refused.message);
      }
      return handle(req as RouteRequest<z.infer<S>>, found.session);
    },
  };
}
