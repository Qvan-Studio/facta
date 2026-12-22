import { describe, expect, it } from "vitest";
import { memoryScopeSchema } from "../../src/core/op/schemas.ts";
import { normalizeRemoteUrl } from "../../src/core/repo-scope.ts";

describe("normalizeRemoteUrl", () => {
  it.each([
    ["git@github.com:Acme/Widgets.git", "repo:acme/widgets"],
    ["https://github.com/acme/widgets", "repo:acme/widgets"],
    ["https://github.com/acme/widgets.git/", "repo:acme/widgets"],
    ["https://github.com/acme/widgets/", "repo:acme/widgets"],
    ["ssh://git@github.com:22/acme/widgets.git", "repo:acme/widgets"],
    ["https://user:secret@github.com/acme/widgets.git", "repo:acme/widgets"],
    ["https://gitlab.com/acme/platform/widgets.git", "repo:acme/platform/widgets"],
    ["https://dev.azure.com/acme/tools/_git/widgets", "repo:acme/tools/widgets"],
    ["  git@github.com:acme/widgets.git\n", "repo:acme/widgets"],
  ])("%s -> %s", (url, scope) => {
    expect(normalizeRemoteUrl(url)).toBe(scope);
  });

  it.each([
    "/srv/git/widgets.git",
    "file:///srv/git/widgets.git",
    "../widgets.git",
    "",
    "   ",
    "not a url",
    "https://github.com/widgets",
    "https://github.com/",
    "git@github.com:widgets.git",
    "https://github.com/acme/wid gets",
    "https://github.com/acme/wid%20gets",
    "https://github.com/acme/../widgets",
    "https://github.com/acme/wi\u00e9dgets",
    "ssh://",
    // Windows local clones: git reads a one-letter "host" as a drive letter, not scp syntax.
    "C:/repos/widgets.git",
    "C:\\repos\\widgets.git",
    "c:repos/widgets",
    "\\\\server\\share\\widgets.git",
  ])("returns null for %j", (url) => {
    expect(normalizeRemoteUrl(url)).toBeNull();
  });
});

describe("normalizeRemoteUrl and the op scope schema", () => {
  const remote = (segments: number, length = 3) =>
    `https://gitlab.example.com/${Array.from({ length: segments }, (_, i) => `${"g".repeat(length)}${i}`).join("/")}.git`;

  it("returns only scopes a memory op accepts", () => {
    const scope = normalizeRemoteUrl(remote(20));
    expect(scope).not.toBeNull();
    expect(memoryScopeSchema.safeParse(scope).success).toBe(true);
  });

  it("returns null past 20 segments or 300 characters of path", () => {
    expect(normalizeRemoteUrl(remote(21))).toBeNull();
    expect(normalizeRemoteUrl(remote(4, 98))).toBeNull(); // 4 x 99 + 3 slashes > 300
  });
});
