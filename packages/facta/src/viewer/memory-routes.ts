import { blame } from "../app/blame.ts";
import { RECALL_MAX_SCOPES, type CallContext } from "../app/index.ts";
import type { MemoryScope } from "../core/op/types.ts";
import type { MemoryRecord, Page } from "../core/ports/index.ts";
import type { RouteContext } from "../daemon/http/routes/context.ts";
import type { RouteDef, RouteResponse } from "../daemon/http/router.ts";
import { EmptyBodySchema, IdSchema, ListQuerySchema, PinBodySchema, SEARCH_LIMIT, SearchBodySchema } from "./api-schemas.ts";
import { apiRoute, refuse } from "./route-kit.ts";
import { listItem, memoryDetail, versionEntries } from "./views.ts";

/* The memory API: each handler parses, asks one service or store read and shapes the answer. */

const VIEWER: CallContext = { agent: "viewer" };

const ok = (json: unknown): RouteResponse => ({ status: 200, json });
const badRequest = (message: string): RouteResponse => refuse(400, "invalid_request", message);
const notFound = (): RouteResponse => refuse(404, "not_found", "No such memory");

const present = <T>(value: T | null): value is T => value !== null;

/** A GET or POST under `/viewer/api/memories/:id`, with the id already checked. */
const withId =
  <R extends { params: Record<string, string> }>(handle: (id: string, req: R) => Promise<RouteResponse>) =>
  async (req: R): Promise<RouteResponse> => {
    const id = IdSchema.safeParse(req.params.id);
    return id.success ? handle(id.data, req) : badRequest("Not a memory id");
  };

async function liveScopes(ctx: RouteContext) {
  return (await ctx.runtime.deps.store.memories.scopeCounts())
    .filter(({ live }) => live > 0)
    .map(({ scope, live }) => ({ scope, count: live }));
}

/** Null for a cursor the store did not make. */
async function headsPage(ctx: RouteContext, scope: MemoryScope | undefined, cursor: string | undefined, limit: number) {
  const { memories } = ctx.runtime.deps.store;
  try {
    return await memories.heads(
      scope === undefined ? {} : { scopes: [scope] },
      { limit, ...(cursor === undefined ? {} : { cursor }) },
    );
  } catch (error) {
    if (error instanceof RangeError && cursor !== undefined) return null;
    throw error;
  }
}

const listResponse = (page: Page<MemoryRecord>): RouteResponse =>
  ok({ items: page.items.map(listItem).filter(present), nextCursor: page.nextCursor });

/** Browsing is not use: the recall records no Touch and no usage. */
async function search(ctx: RouteContext, query: string, scope: MemoryScope | undefined) {
  const scopes = scope === undefined ? (await liveScopes(ctx)).map((entry) => entry.scope) : [scope];
  if (scopes.length === 0) return [];
  const { memories } = await ctx.services.recall(VIEWER, {
    query,
    currentScope: scope ?? null,
    scopes: scopes.slice(0, RECALL_MAX_SCOPES),
    limit: SEARCH_LIMIT,
    recordUse: false,
  });
  const records = await Promise.all(memories.map((memory) => ctx.runtime.deps.store.memories.get(memory.id)));
  return records.filter(present).map(listItem).filter(present);
}

function collectionRoutes(ctx: RouteContext): RouteDef[] {
  return [
    apiRoute(ctx, "GET", "/viewer/api/scopes", undefined, async () => ok({ scopes: await liveScopes(ctx) })),
    apiRoute(ctx, "GET", "/viewer/api/memories", undefined, async ({ query }) => {
      const parsed = ListQuerySchema.safeParse(Object.fromEntries(query));
      if (!parsed.success) return badRequest("Bad list parameters");
      const { scope, cursor, limit } = parsed.data;
      const page = await headsPage(ctx, scope, cursor, limit);
      return page === null ? badRequest("Bad cursor") : listResponse(page);
    }),
    apiRoute(ctx, "POST", "/viewer/api/search", SearchBodySchema, async ({ body }) =>
      ok({ items: await search(ctx, body.query, body.scope) }),
    ),
  ];
}

/** The head of the memory's chain, so the id of an older version shows the current one. */
async function detail(ctx: RouteContext, id: string): Promise<RouteResponse> {
  const { memories } = ctx.runtime.deps.store;
  const record = await memories.get(id);
  if (record === null || record.headId === null) return notFound();
  const head = await memories.get(record.headId);
  if (head === null) return notFound();
  const found = memoryDetail(head, (await memories.chain(id)).length);
  return found === null ? notFound() : ok(found);
}

function readRoutes(ctx: RouteContext): RouteDef[] {
  const path = "/viewer/api/memories/:id";
  return [
    apiRoute(ctx, "GET", path, undefined, withId((id) => detail(ctx, id))),
    apiRoute(ctx, "GET", `${path}/history`, undefined, withId(async (id) =>
      ok({ versions: versionEntries(await ctx.services.history(VIEWER, { id })) }),
    )),
    apiRoute(ctx, "GET", `${path}/blame`, undefined, withId(async (id) => {
      const { store, device } = ctx.runtime.deps;
      const ops = await blame({ store, deviceId: device.deviceId }, id);
      return ops === null ? notFound() : ok({ ops });
    })),
  ];
}

function writeRoutes(ctx: RouteContext): RouteDef[] {
  const path = "/viewer/api/memories/:id";
  return [
    apiRoute(ctx, "POST", `${path}/pin`, PinBodySchema, withId(async (id, { body }) => {
      await ctx.services.pin(VIEWER, { id, value: body.pinned });
      return ok({ pinned: body.pinned });
    })),
    apiRoute(ctx, "POST", `${path}/forget`, EmptyBodySchema, withId(async (id) => {
      const { versions } = await ctx.services.forget(VIEWER, { id });
      return ok({ forgotten: true, versions: versions.length });
    })),
  ];
}

export function memoryRoutes(ctx: RouteContext): RouteDef[] {
  return [...collectionRoutes(ctx), ...readRoutes(ctx), ...writeRoutes(ctx)];
}
