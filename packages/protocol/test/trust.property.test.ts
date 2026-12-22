import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { replayTrust } from "../src/trust.ts";
import { asTrustHeaders, goldenTrust } from "./golden.ts";

describe("shuffling", () => {
  it("really reorders the input (guards the property below from testing one order only)", () => {
    const longest = goldenTrust().reduce((a, b) => (b.headers.length > a.headers.length ? b : a));
    const seen = new Set<string>();
    fc.assert(
      fc.property(fc.shuffledSubarray([...longest.headers], { minLength: longest.headers.length }), (shuffled) => {
        seen.add(shuffled.map((h) => h["opId"]).join());
      }),
      { numRuns: 100 },
    );
    expect(seen.size).toBeGreaterThan(1);
  });
});

describe("replayTrust is independent of input order", () => {
  it.each(goldenTrust())("$name gives the golden result for every permutation", ({ root, headers, expected }) => {
    fc.assert(
      fc.property(fc.shuffledSubarray([...headers], { minLength: headers.length, maxLength: headers.length }), (shuffled) => {
        expect(replayTrust(root, asTrustHeaders(shuffled))).toEqual(expected);
      }),
      { numRuns: 200 },
    );
  });
});
