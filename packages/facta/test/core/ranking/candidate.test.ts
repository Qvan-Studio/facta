import { describe, expect, it } from "vitest";
import { toCandidate, type CandidateBase } from "../../../src/core/ranking/candidate.ts";

const base: CandidateBase = Object.freeze({
  id: "00000000-0000-7000-8000-000000000001",
  scope: "repo:acme/widgets",
  pinned: false,
  createdAt: 1_000,
  vectorRank: 2,
  vectorSimilarity: 0.8,
  textRank: null,
});

describe("toCandidate", () => {
  it("uses zero uses and createdAt when usage is missing", () => {
    expect(toCandidate(base, undefined)).toEqual({ ...base, useCount: 0, lastActiveAt: 1_000 });
  });

  it("falls back to createdAt when the memory was surfaced but never recalled", () => {
    const usage = { useCount: 0, lastUsedAt: null, lastSurfacedAt: 9_000 };
    const c = toCandidate(base, usage);
    expect(c.lastActiveAt).toBe(1_000);
    expect(c).not.toHaveProperty("lastSurfacedAt");
  });

  it("uses lastUsedAt when set", () => {
    const usage = { useCount: 3, lastUsedAt: 5_000, lastSurfacedAt: null };
    expect(toCandidate(base, usage)).toEqual({ ...base, useCount: 3, lastActiveAt: 5_000 });
  });

  it("ignores extra usage fields", () => {
    const usage = { useCount: 1, lastUsedAt: 2_000, lastSurfacedAt: null, lastSurfacedTouchAt: 7 };
    expect(toCandidate(base, usage)).not.toHaveProperty("lastSurfacedTouchAt");
  });
});
