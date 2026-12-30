import { describe, expect, it } from "vitest";
import { changelogSection } from "../../release/changelog.ts";

const CHANGELOG = `# Changelog

## [Unreleased]

## [0.2.0] - 2026-02-02

### Added

- A made-up feature.

## [0.2.0-rc.1]

- The candidate.

## [0.1.0] - 2026-01-01

- First.

[0.1.0]: https://example.com/v0.1.0
`;

describe("changelogSection", () => {
  it("returns the body of the version's section", () => {
    expect(changelogSection(CHANGELOG, "0.2.0")).toBe("### Added\n\n- A made-up feature.");
  });

  it("matches the whole version, not its beginning", () => {
    expect(changelogSection(CHANGELOG, "0.2.0-rc.1")).toBe("- The candidate.");
    expect(changelogSection(CHANGELOG, "0.2")).toBeNull();
  });

  it("stops before the link definitions at the end", () => {
    expect(changelogSection(CHANGELOG, "0.1.0")).toBe("- First.");
  });

  it("reads a file with Windows line endings", () => {
    expect(changelogSection(CHANGELOG.replaceAll("\n", "\r\n"), "0.1.0")).toBe("- First.");
  });

  it.each(["0.3.0", "Unreleased"])("returns null when %s has no section or an empty one", (version) => {
    expect(changelogSection(CHANGELOG, version)).toBeNull();
  });
});
