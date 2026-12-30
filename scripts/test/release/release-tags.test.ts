import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { blockingTag, readReleaseTags } from "../../release/release-tags.ts";

describe("blockingTag", () => {
  it("refuses a version older than a released one", () => {
    expect(blockingTag("0.1.1", ["v0.1.0", "v0.2.0"])).toBe("v0.2.0");
  });

  it("names the newest of the newer tags, in any order", () => {
    expect(blockingTag("0.1.1", ["v0.2.0", "v0.4.0", "v0.3.0"])).toBe("v0.4.0");
  });

  it("compares a final version with final tags only", () => {
    expect(blockingTag("0.2.1", ["v0.2.0", "v0.3.0-rc.1"])).toBeNull();
  });

  it.each([
    ["0.2.0-rc.2", "v0.2.0"],
    ["0.3.0-rc.1", "v0.3.0-rc.2"],
  ])("compares the prerelease %s with every release tag, such as %s", (version, tag) => {
    expect(blockingTag(version, [tag])).toBe(tag);
  });

  it.each([
    ["0.9.0", "v0.10.0"],
    ["1.0.0-rc.9", "v1.0.0-rc.10"],
  ])("compares numbers, not text: %s is older than %s", (version, tag) => {
    expect(blockingTag(version, [tag])).toBe(tag);
    expect(blockingTag(tag.slice(1), [`v${version}`])).toBeNull();
  });

  it.each(["0.2.0", "0.2.0-rc.1"])("does not let the tag of %s block itself", (version) => {
    expect(blockingTag(version, [`v${version}`])).toBeNull();
  });

  it("ignores tags that are not v<semver>", () => {
    expect(blockingTag("0.1.0", ["v2", "vnext", "nightly", "v9.0", "9.0.0", "v9.0.0+1"])).toBeNull();
  });

  it("accepts the first release, when there are no tags", () => {
    expect(blockingTag("0.1.0", [])).toBeNull();
  });
});

describe("readReleaseTags", () => {
  let dir: string;

  // A made-up identity, and nothing from the developer's config that could sign or hook.
  const git = (...args: string[]): void => {
    const config = [
      "user.name=Made Up",
      "user.email=made-up@example.com",
      "commit.gpgsign=false",
      "tag.gpgsign=false",
      "tag.forceSignAnnotated=false",
      "core.hooksPath=/dev/null",
    ].flatMap((setting) => ["-c", setting]);
    execFileSync("git", [...config, ...args], { cwd: dir, stdio: "pipe" });
  };

  const repository = (): void => {
    git("init", "--quiet");
    git("commit", "--quiet", "--allow-empty", "-m", "made up");
  };

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "facta-tags-")));
    // Git sets these in hooks. Left in place, they would point the commands at another repository.
    vi.stubEnv("GIT_DIR", undefined);
    vi.stubEnv("GIT_WORK_TREE", undefined);
    // Git must not find a repository above the temporary directory.
    vi.stubEnv("GIT_CEILING_DIRECTORIES", dirname(dir));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  it("lists the v* tags", () => {
    repository();
    for (const tag of ["v0.1.0", "v0.2.0", "nightly"]) git("tag", tag);
    expect(readReleaseTags(dir)).toEqual(["v0.1.0", "v0.2.0"]);
  });

  it("is empty when there are no tags", () => {
    repository();
    expect(readReleaseTags(dir)).toEqual([]);
  });

  // Columns would put several tags on one line, which no longer reads as a release tag.
  it("lists one tag per entry when the git config asks for columns", () => {
    repository();
    git("config", "column.tag", "always");
    for (const tag of ["v0.1.0", "v0.2.0"]) git("tag", tag);
    expect(readReleaseTags(dir)).toEqual(["v0.1.0", "v0.2.0"]);
  });

  it("throws outside a repository, and says what failed", () => {
    expect(() => readReleaseTags(dir)).toThrow(/^Cannot read the release tags: .*not a git repository/s);
  });
});
