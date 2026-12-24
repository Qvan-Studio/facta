import { describe, expect, it } from "vitest";
import { headsDigestInput } from "../../../src/core/sync/heads-digest.ts";

describe("headsDigestInput", () => {
  const heads = [
    { versionId: "b", pinned: false },
    { versionId: "a", pinned: true },
    { versionId: "B", pinned: false },
  ];

  it("sorts by code unit and marks pins", () => {
    expect(headsDigestInput(heads)).toBe("B:u\na:p\nb:u");
  });

  it("does not depend on the input order, and leaves the input as it was", () => {
    const copy = [...heads];
    expect(headsDigestInput([...heads].reverse())).toBe(headsDigestInput(heads));
    expect(heads).toEqual(copy);
  });

  it("is empty for no heads and changes with a pin", () => {
    expect(headsDigestInput([])).toBe("");
    expect(headsDigestInput([{ versionId: "a", pinned: false }])).not.toBe(headsDigestInput([{ versionId: "a", pinned: true }]));
  });
});
