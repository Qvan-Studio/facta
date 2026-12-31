import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTag, releaseErrors, verifyManifests } from "../../release/verify-release.ts";
import { versionSource, workspace, type FixtureOptions } from "./workspace.ts";

const INFO = parseTag("v0.2.0");
const errorsFor = async (options: FixtureOptions): Promise<string[]> =>
  verifyManifests(await workspace(options), INFO);

describe("parseTag", () => {
  it("publishes a normal tag as latest", () => {
    expect(parseTag("v0.2.0")).toEqual({ version: "0.2.0", prerelease: false, npmTag: "latest" });
  });

  it("publishes a prerelease tag as next", () => {
    expect(parseTag("v0.2.0-rc.1")).toEqual({ version: "0.2.0-rc.1", prerelease: true, npmTag: "next" });
  });

  it.each(["0.2.0", "v0.2", "v0.2.0+1", "release-0.2.0", "vv0.2.0", "v"])("rejects %s", (tag) => {
    expect(() => parseTag(tag)).toThrow(/v<semver>/);
  });
});

describe("verifyManifests", () => {
  it("accepts a workspace that is ready to release", async () => {
    expect(await errorsFor({})).toEqual([]);
  });

  it.each([
    ["a version that differs from the tag", { version: "0.1.9" }, /version is 0\.1\.9/],
    ["a private package", { private: true }, /private/],
    ["a wrong repository url", { repository: { url: "git+https://example.com/x.git", directory: "packages/relay" } }, /repository\.url/],
    [
      "a wrong repository directory",
      { repository: { url: "git+https://github.com/Qvan-Studio/facta.git", directory: "x" } },
      /repository\.directory/,
    ],
    ["no public access", { publishConfig: {} }, /publishConfig\.access/],
    ["another license", { license: "MIT" }, /license/],
    ["a dependency on a private package", { dependencies: { "@qvan-studio/facta-eval": "workspace:*" } }, /facta-eval/],
  ])("reports %s", async (_case, overrides, expected) => {
    const errors = await errorsFor({ manifests: { relay: overrides } });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(expected);
    expect(errors[0]).toContain("packages/relay");
  });

  it("reports a public package that the release would not publish", async () => {
    const errors = await errorsFor({ manifests: { extra: {} } });
    expect(errors).toEqual([expect.stringMatching(/packages\/extra.*PUBLISHED_PACKAGES/)]);
  });

  it("reports the version in the code when it differs from the tag", async () => {
    const errors = await errorsFor({ versionFile: versionSource("0.1.0") });
    expect(errors).toEqual([expect.stringMatching(/version\.ts.*0\.1\.0/)]);
  });
});

describe("releaseErrors", () => {
  it("reports a changelog without a section for the version", async () => {
    const root = await workspace();
    const errors = await releaseErrors(root, INFO, "# Changelog\n\n## [Unreleased]\n\n- x\n", []);
    expect(errors).toEqual([expect.stringMatching(/CHANGELOG\.md.*0\.2\.0/)]);
    expect(await releaseErrors(root, INFO, "## [0.2.0] - 2026-01-01\n\n- x\n", [])).toEqual([]);
  });

  it("reports a newer release tag", async () => {
    const root = await workspace();
    const errors = await releaseErrors(root, INFO, "## [0.2.0] - 2026-01-01\n\n- x\n", ["v0.2.0", "v0.3.0"]);
    expect(errors).toEqual([
      'The tag v0.3.0 is newer than 0.2.0, and an older release would move "latest" backwards. Tag a higher version, or delete v0.3.0 if nothing was released from it.',
    ]);
  });
});

describe("this repository", () => {
  it("has manifests and code that are ready to release at the version in the code", async () => {
    const root = resolve(import.meta.dirname, "../../..");
    const facta = JSON.parse(await readFile(resolve(root, "packages/facta/package.json"), "utf8")) as {
      version: string;
    };
    expect(await verifyManifests(root, parseTag(`v${facta.version}`))).toEqual([]);
  });
});
