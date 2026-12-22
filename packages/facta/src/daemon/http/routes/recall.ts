import { RecallRequestSchema } from "../../../ipc/http-api.ts";
import { asScope, recallScopes } from "../../scope-context.ts";
import type { RouteDef } from "../router.ts";
import type { RouteContext } from "./context.ts";

/** An explicit recall for scripts. Same scope mapping as the socket's `memory.recall`, agent `http`. */
export function recallRoute(ctx: RouteContext): RouteDef<typeof RecallRequestSchema> {
  return {
    method: "POST",
    path: "/recall",
    auth: "token",
    body: RecallRequestSchema,
    async handler({ body }) {
      const scopes = await ctx.resolveRequestScopes(body.cwd);
      const explicit = recallScopes(body.scope, scopes);
      const result = await ctx.services.recall(
        { agent: "http" },
        {
          query: body.query,
          currentScope: asScope(scopes.currentScope),
          ...(explicit === undefined ? {} : { scopes: explicit }),
          ...(body.limit === undefined ? {} : { limit: body.limit }),
        },
      );
      return { status: 200, json: result };
    },
  };
}
