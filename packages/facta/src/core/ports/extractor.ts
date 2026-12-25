import type { MemoryKind, MemoryScope } from "../op/types.ts";
import type { TranscriptEntry } from "../transcript-filter.ts";

/*
 * The Extractor port: a model the user chose turns a slice of a session into candidate facts.
 * The slice leaves the process, so it must hold only filtered and redacted entries. The answer
 * is untrusted: an adapter validates it before it returns anything.
 */

export interface TranscriptSlice {
  readonly sessionId: string;
  readonly repoScope: MemoryScope;
  readonly entries: readonly TranscriptEntry[]; // filtered AND redacted
}

export interface CandidateFact {
  readonly text: string; // 12..400 chars
  readonly kind: MemoryKind;
  readonly scope: "repo" | "global"; // 'repo' = slice.repoScope
  readonly tags: readonly string[]; // 0..5
}

export type ExtractorErrorCode =
  | "unreachable" | "timeout" | "rate_limited" | "server_error" | "unusable_answer" // retryable
  | "auth" | "model_not_found" | "bad_request" | "missing_api_key"; // not retryable

const RETRYABLE: readonly ExtractorErrorCode[] = [
  "unreachable", "timeout", "rate_limited", "server_error", "unusable_answer",
];

/** `message` must never carry a response body, a prompt or a key: it can reach a log. */
export class ExtractorError extends Error {
  readonly code: ExtractorErrorCode;
  readonly status: number | null;

  constructor(code: ExtractorErrorCode, status: number | null, message: string) {
    super(message);
    this.name = "ExtractorError";
    this.code = code;
    this.status = status;
  }

  get retryable(): boolean {
    return RETRYABLE.includes(this.code);
  }
}

export interface Extractor {
  readonly id: string; // 'ollama:<model>' | 'openai-compatible:<model>'
  extract(slice: TranscriptSlice, signal: AbortSignal): Promise<readonly CandidateFact[]>;
}
