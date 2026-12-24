import { viewerRoutes } from "../../../viewer/routes.ts";
import type { RouteDef } from "../router.ts";
import type { RouteContext } from "./context.ts";
import { healthRoute } from "./health.ts";
import { hookRoutes } from "./hooks.ts";
import { recallRoute } from "./recall.ts";

/** Every route the HTTP server serves. */
export function buildRoutes(ctx: RouteContext): RouteDef[] {
  return [healthRoute(ctx), recallRoute(ctx) as RouteDef, ...hookRoutes(ctx), ...viewerRoutes(ctx)];
}

export type { RouteContext } from "./context.ts";
