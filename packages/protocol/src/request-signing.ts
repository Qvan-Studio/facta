import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalBytes } from "./canonical.ts";
import { b64uEncode } from "./encoding.ts";
import { b64u } from "./schemas/primitives.ts";
import { verifyEd25519 } from "./verify.ts";

/*
 * Every relay request except pairing is signed. The signature covers method, path, body hash,
 * timestamp and nonce. The query string is never signed because no endpoint uses one. Nonce reuse
 * and signer trust need relay state: they are not checked here.
 */

export const AUTH_HEADERS = {
  device: "facta-device", // b64u(32): signer public key (a deviceId or a recovery key)
  timestamp: "facta-timestamp", // decimal integer ms
  nonce: "facta-nonce", // b64u(16) random
  signature: "facta-signature", // b64u(64)
} as const;
export const REQUEST_WINDOW_MS = 300_000;

export interface RequestSigningFields {
  readonly method: string; // uppercase, e.g. 'POST'
  readonly path: string; // path only, starts with '/v1/', no query string, no host
  readonly bodySha256: string; // b64u(sha256(raw body bytes)); an empty body hashes the empty array
  readonly timestamp: number; // ms since the Unix epoch
  readonly nonce: string; // b64u(16)
}

export type RequestVerdict =
  | { ok: true; signer: string; nonce: string; timestamp: number }
  | { ok: false; reason: "missing-auth" | "malformed-auth" | "stale-timestamp" | "bad-signature" };

export interface VerifyRequestInput {
  method: string;
  path: string;
  body: Uint8Array;
  headers: Readonly<Record<string, string | string[] | undefined>>; // lower-cased names, as node:http gives them
  nowMs: number;
}

const DEVICE_SCHEMA = b64u(32);
const NONCE_SCHEMA = b64u(16);
const SIGNATURE_SCHEMA = b64u(64);
const TIMESTAMP_RE = /^(0|[1-9][0-9]{0,15})$/;
const PATH_RE = /^\/v1\/[^?#\s]*$/;

export function bodySha256(body: Uint8Array): string {
  return b64uEncode(sha256(body));
}

export function requestSigningInput(fields: RequestSigningFields): Uint8Array {
  const { method, path, bodySha256: bodyHash, timestamp, nonce } = fields;
  return canonicalBytes({ method, path, bodySha256: bodyHash, timestamp, nonce });
}

export function authHeaders(fields: RequestSigningFields & { signer: string; signature: string }): Record<string, string> {
  return {
    [AUTH_HEADERS.device]: fields.signer,
    [AUTH_HEADERS.timestamp]: String(fields.timestamp),
    [AUTH_HEADERS.nonce]: fields.nonce,
    [AUTH_HEADERS.signature]: fields.signature,
  };
}

type Pick = { found: string } | { missing: true } | { malformed: true };

function pick(headers: VerifyRequestInput["headers"], name: string): Pick {
  const value = headers[name];
  if (value === undefined) return { missing: true };
  return typeof value === "string" ? { found: value } : { malformed: true };
}

export type AuthHeadersVerdict =
  | { ok: true; signer: string; nonce: string; timestamp: number; signature: string }
  | { ok: false; reason: "missing-auth" | "malformed-auth" | "stale-timestamp" };

/**
 * What the request line and headers say before the body is read: all four auth headers, well formed
 * and inside the time window. It proves nothing about the signer: only `verifyRequestSignature` does.
 */
export function readAuthHeaders(input: Omit<VerifyRequestInput, "body">): AuthHeadersVerdict {
  const raw = Object.values(AUTH_HEADERS).map((name) => pick(input.headers, name));
  if (raw.some((r) => "missing" in r)) return { ok: false, reason: "missing-auth" };
  const [signer, timestampText, nonce, signature] = raw.map((r) => ("found" in r ? r.found : undefined));
  const malformed =
    signer === undefined || timestampText === undefined || nonce === undefined || signature === undefined ||
    !DEVICE_SCHEMA.safeParse(signer).success || !NONCE_SCHEMA.safeParse(nonce).success ||
    !SIGNATURE_SCHEMA.safeParse(signature).success || !TIMESTAMP_RE.test(timestampText) ||
    !PATH_RE.test(input.path) || !/^[A-Z]+$/.test(input.method);
  if (malformed) return { ok: false, reason: "malformed-auth" };
  const timestamp = Number(timestampText);
  if (Math.abs(input.nowMs - timestamp) > REQUEST_WINDOW_MS) return { ok: false, reason: "stale-timestamp" };
  return { ok: true, signer, nonce, timestamp, signature };
}

export function verifyRequestSignature(input: VerifyRequestInput): RequestVerdict {
  const head = readAuthHeaders(input);
  if (!head.ok) return head;
  const { signer, nonce, timestamp, signature } = head;
  const signed = requestSigningInput({ method: input.method, path: input.path, bodySha256: bodySha256(input.body), timestamp, nonce });
  if (!verifyEd25519(signature, signed, signer)) return { ok: false, reason: "bad-signature" };
  return { ok: true, signer, nonce, timestamp };
}
