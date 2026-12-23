export { MAX_FRAME_BYTES } from "../ipc/framing.ts"; // 1_048_576; defined next to the decoder that enforces it

export const HANDSHAKE_TIMEOUT_MS = 5_000;
export const MAX_CONNECTIONS = 64;
/** Connections over the limit that may wait for their `hello`, to be told why they are refused. */
export const MAX_REFUSED_CONNECTIONS = 16;
export const MAX_INFLIGHT_PER_CONNECTION = 16;
export const SHUTDOWN_GRACE_MS = 5_000;
export const SHUTDOWN_HARD_MS = 15_000;
export const LOG_ROTATE_BYTES = 5_242_880;
export const LOG_KEEP = 3;
export const EMBED_BATCH_SIZE = 32;
export const EMBED_IDLE_MS = 2_000;
export const EMBED_MAX_BACKOFF_MS = 60_000;
export const EXIT_ALREADY_RUNNING = 75;
export const DEFAULT_MAX_BODY_BYTES = 65_536;
export const HTTP_REQUEST_TIMEOUT_MS = 10_000;
export const HTTP_HEADERS_TIMEOUT_MS = 5_000;
export const HTTP_KEEP_ALIVE_MS = 5_000;
export const MIN_PROMPT_CHARS = 8;
export const SESSION_START_DEADLINE_MS = 1_200; // under the hook's 1,500 ms budget
export const PROMPT_DEADLINE_MS = 800; // under the hook's 1,000 ms budget
export const TRANSCRIPT_MAX_BYTES = 209_715_200;
