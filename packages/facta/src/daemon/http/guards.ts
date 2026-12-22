import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { z } from "zod";
import { isCompatible } from "../../ipc/version.ts";

/*
 * The request checks, one small function each, run in the order the design gives (Host, Origin,
 * route, token, protocol, body). A check returns null when the request passes, else the failure
 * to send. Failure messages are fixed strings: they never echo header values or body values.
 */

export interface HttpFailure {
  status: number;
  code: string;
  message: string;
  /** Only for `invalid_body`: the failing paths and zod codes, never the values. */
  issues?: Array<{ path: string; code: string }>;
}

const failure = (status: number, code: string, message: string): HttpFailure => ({ status, code, message });

/** `127.0.0.1` and `localhost` with the daemon's port: the only names this server answers to. */
function ownAuthorities(port: number): string[] {
  return [`127.0.0.1:${port}`, `localhost:${port}`];
}

/** Blocks DNS rebinding: a rebound name arrives with its own Host. */
export function checkHost(headers: IncomingHttpHeaders, port: number): HttpFailure | null {
  const host = headers.host?.toLowerCase();
  if (host !== undefined && ownAuthorities(port).includes(host)) return null;
  return failure(403, "bad_host", "Host is not allowed");
}

/** Blocks cross-site requests: a browser always sends Origin on them; `null` is never ours. */
export function checkOrigin(headers: IncomingHttpHeaders, port: number): HttpFailure | null {
  const { origin } = headers;
  if (origin === undefined) return null;
  const allowed = ownAuthorities(port).map((authority) => `http://${authority}`);
  return allowed.includes(origin.toLowerCase()) ? null : failure(403, "bad_origin", "Origin is not allowed");
}

const sha256 = (text: string): Buffer => createHash("sha256").update(text).digest();
const BEARER = /^Bearer (.+)$/;

/** Compares SHA-256 digests in constant time, so neither content nor length leaks. */
export function checkToken(headers: IncomingHttpHeaders, token: string): HttpFailure | null {
  const presented = BEARER.exec(headers.authorization ?? "")?.[1];
  if (presented !== undefined && timingSafeEqual(sha256(presented), sha256(token))) return null;
  return failure(401, "unauthorized", "A valid Authorization: Bearer token is required");
}

/** `Facta-Protocol`, when sent, must have the daemon's major version. */
export function checkProtocol(headers: IncomingHttpHeaders, protocolVersion: string): HttpFailure | null {
  const sent = headers["facta-protocol"];
  if (sent === undefined || (typeof sent === "string" && isCompatible(sent, protocolVersion))) return null;
  return failure(409, "protocol_mismatch", "The client and the daemon speak different protocol versions; run `facta upgrade`");
}

export function checkContentType(headers: IncomingHttpHeaders): HttpFailure | null {
  const type = headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  return type === "application/json" ? null : failure(415, "unsupported_media_type", "Content-Type must be application/json");
}

export type BodyResult<T> = { ok: true; value: T } | { ok: false; failure: HttpFailure };

const tooLarge = (): HttpFailure => failure(413, "payload_too_large", "The request body is too large");

/** Reads at most `maxBytes`; stops at the first chunk past the limit instead of buffering it. */
function readLimited(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.removeAllListeners("data");
        req.resume();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function issuesOf(error: z.ZodError): Array<{ path: string; code: string }> {
  return error.issues.map((issue) => ({ path: issue.path.join("."), code: issue.code }));
}

/** Content-Type, size limit, JSON parse and schema, in that order. */
export async function readJsonBody<S extends z.ZodType>(
  req: IncomingMessage,
  schema: S,
  maxBytes: number,
): Promise<BodyResult<z.infer<S>>> {
  const typeFailure = checkContentType(req.headers);
  if (typeFailure !== null) return { ok: false, failure: typeFailure };
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, failure: tooLarge() };
  const raw = await readLimited(req, maxBytes);
  if (raw === null) return { ok: false, failure: tooLarge() };
  let json: unknown;
  try {
    json = JSON.parse(raw.toString("utf8"));
  } catch {
    return { ok: false, failure: failure(400, "invalid_json", "The request body is not valid JSON") };
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    failure: { ...failure(400, "invalid_body", "The request body does not match the schema"), issues: issuesOf(parsed.error) },
  };
}
