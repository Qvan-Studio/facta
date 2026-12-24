import { describe, expect, it } from "vitest";
import { ENTRY_MAX_CHARS, MAX_SLICES_PER_JOB, SLICE_MAX_CHARS, sliceEntries } from "../../../src/core/extraction/slice.ts";
import type { TranscriptEntry } from "../../../src/core/transcript-filter.ts";

const entry = (text: string): TranscriptEntry => Object.freeze({ role: "user", text, uuid: null, timestamp: null });
const texts = (slices: readonly (readonly TranscriptEntry[])[]): string[] => slices.flat().map((e) => e.text);
const sized = (label: string): TranscriptEntry => entry(label.padEnd(ENTRY_MAX_CHARS, "."));
const PER_SLICE = SLICE_MAX_CHARS / ENTRY_MAX_CHARS;

describe("sliceEntries", () => {
  it("has the budgets the design names", () => {
    expect([SLICE_MAX_CHARS, MAX_SLICES_PER_JOB, ENTRY_MAX_CHARS]).toEqual([24_000, 8, 4_000]);
  });

  it("returns nothing for no entries", () => {
    expect(sliceEntries([])).toEqual({ slices: [], skipped: 0 });
  });

  it("keeps order and starts a new slice when the next entry does not fit", () => {
    const entries = Object.freeze(Array.from({ length: PER_SLICE + 1 }, (_, i) => sized(`e${i}`)));
    const { slices, skipped } = sliceEntries(entries);
    expect(slices.map((s) => s.length)).toEqual([PER_SLICE, 1]);
    expect(texts(slices)).toEqual(entries.map((e) => e.text));
    expect(skipped).toBe(0);
  });

  it("cuts a long entry to the limit and marks it, without touching the input", () => {
    const long = entry("x".repeat(ENTRY_MAX_CHARS + 1));
    const [cut] = texts(sliceEntries([long]).slices);
    expect(cut).toHaveLength(ENTRY_MAX_CHARS);
    expect(cut?.endsWith(" …[truncated]")).toBe(true);
    expect(long.text).toHaveLength(ENTRY_MAX_CHARS + 1);
    expect(texts(sliceEntries([entry("y".repeat(ENTRY_MAX_CHARS))]).slices)).toEqual(["y".repeat(ENTRY_MAX_CHARS)]);
  });

  it("never cuts a surrogate pair in half", () => {
    const suffix = " …[truncated]".length;
    const text = `${"a".repeat(ENTRY_MAX_CHARS - suffix - 1)}\u{1F600}${"b".repeat(100)}`;
    const [cut] = texts(sliceEntries([entry(text)]).slices);
    expect(cut).not.toMatch(/\p{Surrogate}/u);
  });

  it("keeps the last slices and counts the entries it skipped", () => {
    const total = PER_SLICE * MAX_SLICES_PER_JOB + PER_SLICE;
    const entries = Array.from({ length: total }, (_, i) => sized(`e${i}`));
    const { slices, skipped } = sliceEntries(entries);
    expect(slices).toHaveLength(MAX_SLICES_PER_JOB);
    expect(skipped).toBe(PER_SLICE);
    expect(texts(slices)[0]?.startsWith(`e${PER_SLICE}.`)).toBe(true);
    expect(texts(slices).at(-1)?.startsWith(`e${total - 1}.`)).toBe(true);
  });
});
