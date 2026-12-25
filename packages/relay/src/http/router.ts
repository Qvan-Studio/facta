/*
 * Matches the method and the raw path, reads the body, authenticates and runs the handler. The path
 * is never decoded or normalised, and never logged: logs name the route pattern.
 */
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { RelayError, STATUS_OF } from "../errors.ts";
import type { Log } from "../log.ts";
import type { PushDeps } from "../services/context.ts";
import { authenticate, type AuthOptions } from "./auth.ts";
import { readBody } from "./body.ts";
import { clientAddress, type RateLimiter } from "./rate-limit.ts";
import { refusedStatus, send, sendError, type RelayResponse } from "./respond.ts";
import { admitUpload, type UploadSlots } from "./upload-gate.ts";

export interface RouteRequest {
  readonly signer: string;
  readonly params: Readonly<Record<string, string>>;
  readonly headers: IncomingHttpHeaders;
  readonly body: Uint8Array;
}

export type OpenRequest = Pick<RouteRequest, "params" | "body">;

interface RouteShape {
  readonly method: "GET" | "POST" | "PUT";
  readonly pattern: string; // exact segments; ":name" captures one
}

export interface SignedRoute extends RouteShape {
  readonly auth: AuthOptions;
  handle(request: RouteRequest): Promise<RelayResponse>;
}

/** A route nobody signs: pairing and liveness. */
export interface OpenRoute extends RouteShape {
  readonly auth?: undefined;
  readonly maxBody: number;
  /** Runs before the body is read, with the client's address. */
  gate?(client: string): void;
  handle(request: OpenRequest): Promise<RelayResponse>;
}

export type Route = SignedRoute | OpenRoute;

export interface RouterDeps extends PushDeps {
  readonly limiter: RateLimiter;
  readonly uploads: UploadSlots;
  readonly log: Log;
  /** How long a refused upload is still read. */
  readonly lingerMs: number;
  readonly trustProxy: boolean;
}

interface Match {
  readonly route: Route;
  readonly params: Readonly<Record<string, string>>;
}

function matchPattern(pattern: string, segments: readonly string[]): Record<string, string> | undefined {
  const parts = pattern.split("/");
  if (parts.length !== segments.length) return undefined;
  const params: Record<string, string> = {};
  for (const [i, part] of parts.entries()) {
    const actual = segments[i] ?? "";
    if (part.startsWith(":")) params[part.slice(1)] = actual;
    else if (part !== actual) return undefined;
  }
  return params;
}

function findRoute(routes: readonly Route[], method: string, path: string): Match | undefined {
  const segments = path.split("/");
  for (const route of routes) {
    if (route.method !== method) continue;
    const params = matchPattern(route.pattern, segments);
    if (params !== undefined) return { route, params };
  }
  return undefined;
}

async function dispatch(deps: RouterDeps, match: Match, req: IncomingMessage, path: string): Promise<RelayResponse> {
  const { route, params } = match;
  if (path !== req.url) throw new RelayError("invalid-request", "No route takes a query string");
  if (route.auth === undefined) {
    route.gate?.(clientAddress(req, deps.trustProxy));
    return route.handle({ params, body: await readBody(req, route.maxBody) });
  }
  const head = { method: route.method, path, headers: req.headers, params };
  const release = route.auth.admitFirst === true ? admitUpload(deps, head) : undefined;
  try {
    const body = await readBody(req, route.auth.maxBody);
    const { signer } = authenticate(deps, deps.limiter, { ...head, body }, route.auth);
    return await route.handle({ signer, params, headers: req.headers, body });
  } finally {
    release?.(); // the body is not held past the handler
  }
}

function fail(deps: RouterDeps, res: ServerResponse, error: unknown): void {
  if (!(error instanceof RelayError)) {
    // The name only: a message can carry paths or data.
    deps.log("error", "request failed", { errName: error instanceof Error ? error.name : "unknown" });
  }
  if (refusedStatus(res.req.socket) !== undefined) return; // refuseSocket answers and drops the socket
  if (res.headersSent) res.destroy();
  else sendError(res, error instanceof RelayError ? error : new RelayError("internal", "Internal error"), deps.lingerMs);
}

export function createRouter(routes: readonly Route[], deps: RouterDeps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const started = performance.now();
    const raw = req.url ?? "";
    const query = raw.indexOf("?");
    const path = query === -1 ? raw : raw.slice(0, query);
    const match = findRoute(routes, req.method ?? "", path);
    try {
      if (match === undefined) throw new RelayError("not-found", "No such route");
      await send(res, await dispatch(deps, match, req, path));
    } catch (error) {
      fail(deps, res, error);
    }
    deps.log("info", "request", {
      method: req.method,
      route: match?.route.pattern ?? "unmatched",
      // A timed-out upload was answered on the bare socket, not through `res`.
      status: res.headersSent ? res.statusCode : (refusedStatus(req.socket) ?? STATUS_OF.internal),
      ms: Math.round(performance.now() - started),
    });
  };
}
