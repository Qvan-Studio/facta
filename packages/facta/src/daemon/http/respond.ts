import type { ServerResponse } from "node:http";
import type { HttpFailure } from "./guards.ts";

export interface RouteResponse {
  status: number;
  json?: unknown;
  body?: string | Uint8Array;
  headers?: Record<string, string>;
}

const JSON_CSP = "default-src 'none'; frame-ancestors 'none'";

/** On every response, success or failure. The viewer (#25) sets its own CSP for HTML. */
const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
} as const;

export function applySecurityHeaders(res: ServerResponse): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
}

function sendJson(res: ServerResponse, status: number, json: unknown): void {
  const body = JSON.stringify(json);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "content-security-policy": JSON_CSP,
  });
  res.end(body);
}

export function sendFailure(res: ServerResponse, failure: HttpFailure): void {
  const error = { code: failure.code, message: failure.message, ...(failure.issues === undefined ? {} : { issues: failure.issues }) };
  sendJson(res, failure.status, { error });
}

export function sendRouteResponse(res: ServerResponse, response: RouteResponse): void {
  if (response.json !== undefined) {
    for (const [name, value] of Object.entries(response.headers ?? {})) res.setHeader(name, value);
    sendJson(res, response.status, response.json);
    return;
  }
  res.writeHead(response.status, response.headers ?? {});
  res.end(response.body);
}
