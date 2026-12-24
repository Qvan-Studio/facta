import type { IncomingHttpHeaders, IncomingMessage, RequestListener, ServerResponse } from "node:http";
import type { z } from "zod";
import { toHttpError } from "../errors.ts";
import { DEFAULT_MAX_BODY_BYTES } from "../limits.ts";
import type { Logger } from "../log.ts";
import { checkProtocol, checkToken, readJsonBody, type HttpFailure } from "./guards.ts";
import { sendFailure, sendRouteResponse, type RouteResponse } from "./respond.ts";

export type { RouteResponse } from "./respond.ts";

export type RouteAuth = "token" | "session" | "public"; // 'session' is the viewer's (viewer/runtime.ts)

export interface RouteRequest<B> {
  body: B;
  params: Record<string, string>;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  /** The port the request arrived on: the daemon's own. */
  localPort: number;
  /** Aborted when the client goes away before the response is written. */
  signal: AbortSignal;
  log: Logger;
}

export interface RouteDef<S extends z.ZodType = z.ZodType> {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string; // exact segments; ":name" captures one segment
  auth: RouteAuth;
  body?: S; // required for POST/PUT
  maxBodyBytes?: number; // default DEFAULT_MAX_BODY_BYTES
  /** A refusal that comes before auth, whoever is asking. */
  guard?: (headers: IncomingHttpHeaders) => HttpFailure | null;
  handler: (req: RouteRequest<z.infer<S>>) => Promise<RouteResponse>;
}

export interface AuthStrategy {
  kind: RouteAuth;
  check(req: IncomingMessage): Promise<boolean>;
}

export interface RouterOptions {
  /** The daemon's protocol version, for the `Facta-Protocol` check. */
  protocolVersion: string;
  /** Called after a non-GET route succeeded (the server kicks the embed worker here). */
  onWrite?: () => void;
}

/** The `token` strategy: the bearer token against the one the daemon read at startup. */
export function createTokenAuth(token: string): AuthStrategy {
  return { kind: "token", check: (req) => Promise.resolve(checkToken(req.headers, token) === null) };
}

const NOT_FOUND: HttpFailure = { status: 404, code: "not_found", message: "No such route" };
const METHOD_NOT_ALLOWED: HttpFailure = { status: 405, code: "method_not_allowed", message: "Method not allowed" };
const UNAUTHORIZED: HttpFailure = { status: 401, code: "unauthorized", message: "A valid Authorization: Bearer token is required" };
const NO_SESSION: HttpFailure = { status: 401, code: "unauthorized", message: "A valid viewer session is required" };

interface Match {
  route: RouteDef;
  params: Record<string, string>;
}

/** Params of `route` for `segments`, or null when the shape differs. */
function matchSegments(route: RouteDef, segments: string[]): Record<string, string> | null {
  const pattern = route.path.split("/");
  if (pattern.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (const [index, part] of pattern.entries()) {
    const actual = segments[index] ?? "";
    if (part.startsWith(":")) params[part.slice(1)] = actual;
    else if (part !== actual) return null;
  }
  return params;
}

function decodeSegments(path: string): string[] | null {
  try {
    return path.split("/").map(decodeURIComponent);
  } catch {
    return null;
  }
}

/** The route for the method and path, or the 404/405 failure. The path is matched, never logged. */
function findRoute(routes: readonly RouteDef[], method: string, path: string): Match | HttpFailure {
  const segments = decodeSegments(path);
  if (segments === null) return NOT_FOUND;
  let pathMatched = false;
  for (const route of routes) {
    const params = matchSegments(route, segments);
    if (params === null) continue;
    pathMatched = true;
    if (route.method === method) return { route, params };
  }
  return pathMatched ? METHOD_NOT_ALLOWED : NOT_FOUND;
}

const isMatch = (found: Match | HttpFailure): found is Match => "route" in found;

async function authorize(route: RouteDef, auth: readonly AuthStrategy[], req: IncomingMessage): Promise<boolean> {
  if (route.auth === "public") return true;
  const strategy = auth.find((candidate) => candidate.kind === route.auth);
  return strategy !== undefined && (await strategy.check(req));
}

function abortOnClose(res: ServerResponse): AbortSignal {
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller.signal;
}

/** Steps 3 to 7 of the pipeline; Host and Origin were checked by the server before this. */
export function createRouter(routes: RouteDef[], auth: AuthStrategy[], log: Logger, opts: RouterOptions): RequestListener {
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = req.url ?? "/";
    const split = raw.indexOf("?");
    const path = split === -1 ? raw : raw.slice(0, split);
    const found = findRoute(routes, req.method ?? "GET", path);
    if (!isMatch(found)) return sendFailure(res, found);
    const { route, params } = found;
    const refused = route.guard?.(req.headers) ?? null;
    if (refused !== null) return sendFailure(res, refused);
    if (!(await authorize(route, auth, req))) return sendFailure(res, route.auth === "session" ? NO_SESSION : UNAUTHORIZED);
    const protocol = checkProtocol(req.headers, opts.protocolVersion);
    if (protocol !== null) return sendFailure(res, protocol);

    let body: unknown;
    if (route.body !== undefined) {
      const read = await readJsonBody(req, route.body, route.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
      if (!read.ok) {
        // An oversize client may still be sending: close the connection once the answer is out.
        if (read.failure.status === 413) res.setHeader("connection", "close");
        return sendFailure(res, read.failure);
      }
      body = read.value;
    }
    const query = new URLSearchParams(split === -1 ? "" : raw.slice(split + 1));
    const response = await route.handler({ body, params, query, headers: req.headers, localPort: req.socket.localPort ?? 0, signal: abortOnClose(res), log });
    sendRouteResponse(res, response);
    if (route.method !== "GET" && response.status < 400) opts.onWrite?.();
  }

  return (req, res) => {
    handle(req, res).catch((error: unknown) => {
      const mapped = toHttpError(error);
      log.warn("request failed", { status: mapped.status, ...mapped.log });
      if (res.headersSent) res.destroy();
      else sendFailure(res, mapped);
    });
  };
}
