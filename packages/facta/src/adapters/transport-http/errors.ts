import { ErrorResponseSchema, REQUEST_WINDOW_MS, type ErrorCode } from "@qvan-studio/facta-protocol";
import { TransportError, type TransportErrorKind } from "../../core/ports/index.ts";
import { parseRetryAfter } from "./retry-after.ts";

/* HTTP status and the relay's error code to a TransportError. The relay's text is never repeated. */

export interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly bytes: Uint8Array;
}

function errorOf(bytes: Uint8Array): { code?: ErrorCode; opId?: string | undefined } {
  try {
    const parsed = ErrorResponseSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    return parsed.success ? parsed.data.error : {};
  } catch {
    return {};
  }
}

const BY_STATUS: Readonly<Record<number, TransportErrorKind>> = {
  401: "unauthorized",
  403: "forbidden",
  404: "not-found",
  408: "offline",
  409: "conflict",
  410: "gone",
  413: "payload-too-large",
  429: "rate-limited",
};

function kindOf(status: number, code: ErrorCode | undefined): TransportErrorKind {
  if (status === 409 && (code === "out-of-order" || code === "hash-mismatch")) return code;
  if (status === 429 && code === "quota-exceeded") return "over-quota";
  return BY_STATUS[status] ?? (status >= 500 ? "server" : "bad-response");
}

/** The relay answers every authentication failure alike, so a wrong clock shows only in `date`. */
function clockHint(status: number, headers: Headers, nowMs: number): string {
  if (status !== 401) return "";
  const relayMs = Date.parse(headers.get("date") ?? "");
  return Math.abs(relayMs - nowMs) > REQUEST_WINDOW_MS ? "; this device's clock is off from the relay's" : "";
}

export function relayError({ status, headers, bytes }: Reply, nowMs: number): TransportError {
  const { code, opId } = errorOf(bytes);
  const kind = kindOf(status, code);
  const hint = clockHint(status, headers, nowMs);
  const message = `the relay answered ${status} (${kind})${hint}`;
  // The relay, or a proxy, gave up on a request that was still arriving.
  const interrupted = status === 408 ? "timed-out" : undefined;
  const retryAfterMs = parseRetryAfter(headers.get("retry-after"), nowMs);
  return new TransportError(kind, message, status, retryAfterMs, opId, interrupted, hint === "" ? undefined : true);
}
