const MIN_MS = 1_000;
const MAX_MS = 3_600_000;
const DELTA_SECONDS = /^[0-9]+$/;
// IMF-fixdate (RFC 9110): the one form a server may send. Date.parse alone accepts far more.
const HTTP_DATE = /^[A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT$/;

const clamp = (ms: number): number => Math.min(MAX_MS, Math.max(MIN_MS, ms));

/** `Retry-After` as milliseconds from `nowMs`, clamped to 1 s .. 1 h; undefined if unreadable. */
export function parseRetryAfter(value: string | null, nowMs: number): number | undefined {
  if (value === null) return undefined;
  if (DELTA_SECONDS.test(value)) return clamp(Number(value) * 1000);
  if (!HTTP_DATE.test(value)) return undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : clamp(at - nowMs);
}
