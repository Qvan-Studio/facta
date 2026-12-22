import type { RouteDef } from "../router.ts";
import type { RouteContext } from "./context.ts";
import { healthRoute } from "./health.ts";
import { recallRoute } from "./recall.ts";

/** Every route the HTTP server serves. #23 appends the hook routes and #25 the viewer routes. */
export function buildRoutes(ctx: RouteContext): RouteDef[] {
  return [healthRoute(ctx), recallRoute(ctx) as RouteDef];
}

export type { RouteContext } from "./context.ts";
