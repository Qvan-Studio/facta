import { describe, expect, it } from "vitest";
import { compareVersions } from "../../release/version-order.ts";

// The cases of packages/facta/test/cli/install/compare-versions.test.ts, so both copies stay equal.
describe("compareVersions", () => {
  // Each entry is lower than the next one; the list is the order semver.org gives, plus number cases.
  const ASCENDING = [
    "0.1.0",
    "0.2.0",
    "0.10.0",
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0-rc.1",
    "1.0.0",
    "1.0.9",
    "1.0.10",
    "2.0.0",
    "10.0.0",
  ];

  it("orders versions by number and prerelease, in both directions", () => {
    for (const [i, lower] of ASCENDING.entries()) {
      for (const higher of ASCENDING.slice(i + 1)) {
        expect([lower, higher, compareVersions(lower, higher)]).toEqual([lower, higher, -1]);
        expect([higher, lower, compareVersions(higher, lower)]).toEqual([higher, lower, 1]);
      }
    }
  });

  it("is 0 for equal versions and ignores build metadata", () => {
    expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
    expect(compareVersions("1.2.3-rc.1", "1.2.3-rc.1")).toBe(0);
    expect(compareVersions("1.2.3+a", "1.2.3+b")).toBe(0);
  });

  it.each(["", "1", "1.2", "v1.2.3", "1.2.3.4", "1.2.x", "../1.2.3", "1.2.3-", "1.2.3/..", "1.2.3-a..b"])(
    "refuses %j",
    (bad) => {
      expect(() => compareVersions(bad, "1.0.0")).toThrow(/not a version/);
      expect(() => compareVersions("1.0.0", bad)).toThrow(/not a version/);
    },
  );
});
