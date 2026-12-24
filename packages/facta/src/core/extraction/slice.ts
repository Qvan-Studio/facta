import type { TranscriptEntry } from "../transcript-filter.ts";

/*
 * Cuts a session into pieces a local model can read, one request each. Pure. Callers redact
 * before slicing (a cut through a secret could leave a part no pattern matches) and again on what
 * they send (a cut can also create a match).
 */

export const SLICE_MAX_CHARS = 24_000;
export const MAX_SLICES_PER_JOB = 8;
export const ENTRY_MAX_CHARS = 4_000;
const TRUNCATED = " …[truncated]";
const HIGH_SURROGATE_AT_END = /[\uD800-\uDBFF]$/;

export interface Slicing {
  readonly slices: readonly (readonly TranscriptEntry[])[];
  /** Entries left out because the session needs more than MAX_SLICES_PER_JOB slices. */
  readonly skipped: number;
}

function cut(entry: TranscriptEntry): TranscriptEntry {
  if (entry.text.length <= ENTRY_MAX_CHARS) return entry;
  const head = entry.text.slice(0, ENTRY_MAX_CHARS - TRUNCATED.length).replace(HIGH_SURROGATE_AT_END, "");
  return { ...entry, text: head + TRUNCATED };
}

/** Order is kept. Past the limit the LAST slices stay: a session's end holds its conclusions. */
export function sliceEntries(entries: readonly TranscriptEntry[]): Slicing {
  const slices: TranscriptEntry[][] = [];
  let current: TranscriptEntry[] = [];
  let size = 0;
  for (const entry of entries.map(cut)) {
    if (size + entry.text.length > SLICE_MAX_CHARS && current.length > 0) {
      slices.push(current);
      current = [];
      size = 0;
    }
    current.push(entry);
    size += entry.text.length;
  }
  if (current.length > 0) slices.push(current);
  const dropped = slices.slice(0, Math.max(0, slices.length - MAX_SLICES_PER_JOB));
  return { slices: slices.slice(dropped.length), skipped: dropped.reduce((sum, slice) => sum + slice.length, 0) };
}
