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
  writeJsonHead(res, status, body);
  res.end(body);
}

function writeJsonHead(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
}

/*
 * Closing while upload bytes are still unread makes the kernel reset the connection, and the client
 * may lose the answer with it. So the answer is written whole first, what still arrives is thrown
 * away, up to a limit in bytes and in time, and only ending the response closes the socket.
 */
const LINGER_MAX_BYTES = 8_388_608;

function writeThenLinger(res: ServerResponse, body: string, lingerMs: number): void {
  const { req } = res;
  res.write(body);
  let left = LINGER_MAX_BYTES;
  const finish = (): void => {
    clearTimeout(timer);
    req.off("data", discard).off("end", finish).off("close", finish).pause();
    res.end();
  };
  const discard = (chunk: Buffer): void => {
    left -= chunk.length;
    if (left < 0) finish();
  };
  const timer = setTimeout(finish, lingerMs);
  req.on("data", discard).on("end", finish).on("close", finish).resume();
}

export function sendError(res: ServerResponse, error: RelayError, lingerMs: number, status: number = STATUS_OF[error.code]): void {
  const { retryAfterSeconds } = error.detail;
  if (retryAfterSeconds !== undefined) res.setHeader("retry-after", String(retryAfterSeconds));
  if (res.req.complete || res.req.destroyed) return sendJson(res, status, errorBody(error));
  // What the client is still sending is not kept: close once it has had the answer.
  res.setHeader("connection", "close");
  const body = JSON.stringify(errorBody(error));
  writeJsonHead(res, status, body);
  writeThenLinger(res, body, lingerMs);
}

/** What pipeline rejects with when the response closed under it: the client's doing, not ours. */
const CLIENT_GONE: ReadonlySet<string> = new Set(["ERR_STREAM_PREMATURE_CLOSE", "ERR_STREAM_UNABLE_TO_PIPE"]);

export async function send(res: ServerResponse, response: RelayResponse): Promise<void> {
  if ("json" in response) return sendJson(res, response.status, response.json);
  res.writeHead(response.status, { "content-type": "application/octet-stream", "content-length": response.size });
  const file = response.file.createReadStream(); // closes the file when done or destroyed
  try {
    await pipeline(file, res);
  } catch (error) {
    file.destroy(); // pipeline leaves it open when the response was gone before it started
    if (!CLIENT_GONE.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

/** How long a refused socket may take to accept its answer before it is dropped anyway. */
const REFUSAL_FLUSH_MS = 1_000;

const refusals = new WeakMap<Duplex, number>();

/** The status `refuseSocket` answered with on this socket, if it did. */
export const refusedStatus = (socket: Duplex): number | undefined => refusals.get(socket);

/**
 * For requests node:http refuses or times out, answered on the bare socket. It is destroyed, not
 * only ended: node no longer times it, so a peer that keeps its side open would hold it for good.
 */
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
  refusals.set(socket, status);
  const fallback = setTimeout(() => socket.destroy(), REFUSAL_FLUSH_MS);
  socket.once("close", () => clearTimeout(fallback));
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\n${lines.join("\r\n")}\r\n\r\n${body}`, () => socket.destroy());
}
