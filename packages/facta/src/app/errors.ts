import type { ClockAheadError } from "../core/ports/clock.ts";

/*
 * What the services throw. Messages never contain memory text or secrets: adapters (#20-#22,
 * #26) map `code` to their own protocol. Store errors other than these are not caught; they
 * propagate after the transaction rolled back.
 */

export type AppErrorCode = "invalid_input" | "not_found" | "conflict" | "writes_blocked";

export abstract class AppError extends Error {
  abstract readonly code: AppErrorCode;
}

export class InvalidInputError extends AppError {
  readonly code = "invalid_input";
  /** Dotted path of the first failing input field ("scope", "tags.0"), or "input". */
  readonly field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "InvalidInputError";
    this.field = field;
  }
}

export class NotFoundError extends AppError {
  readonly code = "not_found";
  readonly id: string;

  constructor(id: string, message = `No live memory with id ${id}`) {
    super(message);
    this.name = "NotFoundError";
    this.id = id;
  }
}

/** The memory the write targeted changed (was forgotten) while the write was being prepared. */
export class ConflictError extends AppError {
  readonly code = "conflict";

  constructor(message = "The memory changed while the write was in progress; try again") {
    super(message);
    this.name = "ConflictError";
  }
}

/** The clock is past the drift cap (#6's ClockAheadError), so this device stopped writing. */
export class WritesBlockedError extends AppError {
  readonly code = "writes_blocked";
  readonly aheadMs: number;

  constructor(cause: ClockAheadError) {
    super(
      `Writes are blocked: this device's clock is ${cause.aheadMs} ms behind its stored clock state. ` +
        "Run `facta device reset` to retire this device id and enroll a new one.",
      { cause },
    );
    this.name = "WritesBlockedError";
    this.aheadMs = cause.aheadMs;
  }
}

/** Reported in a result when a best-effort step did not happen; never thrown. */
export type AppWarning =
  | "dedup_skipped"
  | "keyword_only"
  | "vector_deferred"
  | "tags_dropped"
  | "usage_not_recorded"
  | "touch_not_recorded";
