/*
 * Every response carries the protocol header, is never cached or sniffed, and has no CORS header:
 * the relay is called by the CLI and the daemon, never by a browser.
 */
import type { FileHandle } from "node:fs/promises";
import { STATUS_CODES, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream/promises";
import { PROTOCOL_HEADER, WIRE_PROTOCOL_VERSION, type ErrorResponse } from "@qvan-studio/facta-protocol";
import { RelayError, STATUS_OF } from "../errors.ts";

export type RelayResponse =
  | { readonly status: number; readonly json: unknown }
  | { readonly status: number; readonly file: FileHandle; readonly size: number };

const BASE_HEADERS: Readonly<Record<string, string>> = {
  [PROTOCOL_HEADER]: String(WIRE_PROTOCOL_VERSION),
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

export function applyBaseHeaders(res: ServerResponse): void {
  for (const [name, value] of Object.entries(BASE_HEADERS)) res.setHeader(name, value);
}

const errorBody = (error: RelayError): ErrorResponse => ({
  error: { code: error.code, message: error.message, ...(error.detail.opId === undefined ? {} : { opId: error.detail.opId }) },
});

function sendJson(res: ServerResponse, status: number, json: unknown): void {
  const body = JSON.stringify(json);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

export function sendError(res: ServerResponse, error: RelayError, status: number = STATUS_OF[error.code]): void {
  const { retryAfterSeconds } = error.detail;
  if (retryAfterSeconds !== undefined) res.setHeader("retry-after", String(retryAfterSeconds));
  // What the client is still sending is not read: close once the answer is out.
  if (!res.req.complete) res.setHeader("connection", "close");
  sendJson(res, status, errorBody(error));
}

export async function send(res: ServerResponse, response: RelayResponse): Promise<void> {
  if ("json" in response) return sendJson(res, response.status, response.json);
  res.writeHead(response.status, { "content-type": "application/octet-stream", "content-length": response.size });
  await pipeline(response.file.createReadStream(), res); // closes the file
}

/** For requests node:http refuses before there is a response object. */
export function refuseSocket(socket: Duplex, status: number): void {
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const body = JSON.stringify(errorBody(new RelayError("invalid-request", "Bad request")));
  const headers = {
    ...BASE_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(body)),
    connection: "close",
  };
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\n${lines.join("\r\n")}\r\n\r\n${body}`);
}
