import type { RouteContext } from "../daemon/http/routes/context.ts";
import type { RouteDef, RouteRequest, RouteResponse } from "../daemon/http/router.ts";
import { EmptyBodySchema, LaunchBodySchema, MAX_BODY_BYTES } from "./api-schemas.ts";
import { memoryRoutes } from "./memory-routes.ts";
import { checkFetchMetadata, requireOwnOrigin } from "./request-guards.ts";
import { apiRoute, refuse } from "./route-kit.ts";
import { SESSION_MAX_AGE_MS, sessionCookieName, sessionOf } from "./sessions.ts";

/*
 * Every route under /viewer. Public: the page, its files (no data) and the code exchange, which
 * the launch code authenticates. Everything else needs the session cookie.
 */

function sessionCookie(port: number, value: string, maxAgeSeconds: number): string {
  return `${sessionCookieName(port)}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}`;
}

function assetResponse(ctx: RouteContext, name: string): RouteResponse {
  const asset = ctx.runtime.viewer.assets.get(name);
  if (asset === undefined) return refuse(404, "not_found", "No such file");
  return { status: 200, body: asset.body, headers: { "content-type": asset.type } };
}

/** `index.html` is served as the page only. */
const fileRoute = (ctx: RouteContext, path: string, nameOf: (file: string) => string): RouteDef => ({
  method: "GET",
  path,
  auth: "public",
  async handler({ params }) {
    const file = params.file ?? "";
    if (file.endsWith(".html")) return refuse(404, "not_found", "No such file");
    return assetResponse(ctx, nameOf(file));
  },
});

function staticRoutes(ctx: RouteContext): RouteDef[] {
  const page: RouteDef = {
    method: "GET",
    path: "/viewer",
    auth: "public",
    guard: (headers) => checkFetchMetadata(headers, { api: false }),
    handler: async () => assetResponse(ctx, "index.html"),
  };
  return [
    page,
    fileRoute(ctx, "/viewer/assets/:file", (file) => file),
    fileRoute(ctx, "/viewer/assets/views/:file", (file) => `views/${file}`),
  ];
}

/** The body is never logged: the code is a bearer secret until it is used. */
function exchangeRoute(ctx: RouteContext): RouteDef<typeof LaunchBodySchema> {
  return {
    method: "POST",
    path: "/viewer/session",
    auth: "public",
    body: LaunchBodySchema,
    maxBodyBytes: MAX_BODY_BYTES,
    guard: (headers) => checkFetchMetadata(headers, { api: true }),
    async handler({ body, headers, localPort }) {
      const refused = requireOwnOrigin(headers, localPort);
      if (refused !== null) return { status: refused.status, json: { error: { code: refused.code, message: refused.message } } };
      const { launchCodes, sessions, now } = ctx.runtime.viewer;
      if (!launchCodes.redeem(body.code, now())) return refuse(401, "unauthorized", "This launch code is not valid");
      const { sessionId, csrfToken } = sessions.create(now());
      return {
        status: 200,
        json: { csrfToken },
        headers: { "set-cookie": sessionCookie(localPort, sessionId, SESSION_MAX_AGE_MS / 1000) },
      };
    },
  };
}

function sessionRoutes(ctx: RouteContext): RouteDef[] {
  const current = apiRoute(ctx, "GET", "/viewer/api/session", undefined, async (_req, session) => ({
    status: 200,
    json: { csrfToken: session.csrfToken },
  }));
  const logout = apiRoute(ctx, "POST", "/viewer/api/logout", EmptyBodySchema, async (req: RouteRequest<unknown>) => {
    const found = sessionOf(ctx.runtime.viewer, req.headers.cookie, req.localPort);
    if (found !== null) ctx.runtime.viewer.sessions.destroy(found.sessionId);
    return { status: 200, json: {}, headers: { "set-cookie": sessionCookie(req.localPort, "", 0) } };
  });
  return [exchangeRoute(ctx) as RouteDef, current, logout];
}

export function viewerRoutes(ctx: RouteContext): RouteDef[] {
  return [...staticRoutes(ctx), ...sessionRoutes(ctx), ...memoryRoutes(ctx)];
}
