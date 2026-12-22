import type { HealthResponse } from "../../../ipc/http-api.ts";
import type { RouteDef } from "../router.ts";
import type { RouteContext } from "./context.ts";

export function healthRoute(ctx: RouteContext): RouteDef {
  return {
    method: "GET",
    path: "/health",
    auth: "token",
    async handler() {
      const json: HealthResponse = {
        ok: true,
        protocolVersion: ctx.protocolVersion,
        daemonVersion: ctx.daemonVersion,
        embedBacklog: await ctx.runtime.embedBacklog(),
      };
      return { status: 200, json };
    },
  };
}
