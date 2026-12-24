/* The one error the relay answers with. Each wire code has exactly one HTTP status. */
import type { ErrorCode } from "@qvan-studio/facta-protocol";

export const STATUS_OF = {
  "invalid-request": 400,
  unauthenticated: 401,
  forbidden: 403,
  "not-found": 404,
  "not-uploaded": 404,
  gone: 410,
  expired: 410,
  conflict: 409,
  "out-of-order": 409,
  "hash-mismatch": 409,
  "slot-taken": 409,
  "payload-too-large": 413,
  "unsupported-version": 400,
  "rate-limited": 429,
  "quota-exceeded": 429,
  internal: 500,
} as const satisfies Record<ErrorCode, number>;

export interface RelayErrorDetail {
  readonly opId?: string;
  readonly retryAfterSeconds?: number;
}

/** `message` is sent to the client: fixed text only, never request data. */
export class RelayError extends Error {
  readonly code: ErrorCode;
  readonly detail: RelayErrorDetail;

  constructor(code: ErrorCode, message: string, detail: RelayErrorDetail = {}) {
    super(message);
    this.name = "RelayError";
    this.code = code;
    this.detail = detail;
  }
}
