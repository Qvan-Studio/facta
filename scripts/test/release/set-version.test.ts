import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isReleaseVersion, setVersions } from "../../release/set-version.ts";
import { versionSource, workspace } from "./workspace.ts";

const read = (root: string, path: string): Promise<string> => readFile(join(root, path), "utf8");
const versionOf = async (root: string, dir: string): Promise<unknown> =>
  (JSON.parse(await read(root, `packages/${dir}/package.json`)) as { version: unknown }).version;

describe("isReleaseVersion", () => {
  it.each(["0.1.0", "1.2.3-rc.1", "10.20.30", "1.0.0-alpha"])("accepts %s", (version) => {
    expect(isReleaseVersion(version)).toBe(true);
  });

  it.each(["v0.1.0", "1.2", "1.2.3+build", "01.2.3", "1.2.3-", "1.2.3-rc..1", "1.2.3-01", "1.2.3\n", ""])(
    "rejects %j",
    (version) => {
      expect(isReleaseVersion(version)).toBe(false);
    },
  );
});

describe("setVersions", () => {
  it("sets the version in the published packages and the code, and leaves eval alone", async () => {
    const root = await workspace();
    const changed = await setVersions(root, "0.3.0-rc.1");
    expect(changed).toEqual([
      "packages/protocol/package.json",
      "packages/relay/package.json",
      "packages/facta/package.json",
      "packages/facta/src/ipc/version.ts",
    ]);
    for (const dir of ["protocol", "relay", "facta"]) expect(await versionOf(root, dir)).toBe("0.3.0-rc.1");
    expect(await versionOf(root, "eval")).toBe("0.0.0");
    expect(await read(root, "packages/facta/src/ipc/version.ts")).toBe(versionSource("0.3.0-rc.1"));
  });

  it("changes nothing but the version line of a manifest", async () => {
    const root = await workspace();
    const before = await read(root, "packages/facta/package.json");
    await setVersions(root, "0.3.0");
    const after = await read(root, "packages/facta/package.json");
    expect(after).toBe(before.replace('"version": "0.2.0"', '"version": "0.3.0"'));
  });

  it("reports no file when the version is already set", async () => {
    expect(await setVersions(await workspace(), "0.2.0")).toEqual([]);
  });

  it("refuses an invalid version and writes nothing", async () => {
    const root = await workspace();
    await expect(setVersions(root, "v0.3.0")).rejects.toThrow(/not a release version/);
    expect(await versionOf(root, "protocol")).toBe("0.2.0");
  });

  it.each([
    ["missing", "export const OTHER = 1;\n"],
    ["declared twice", versionSource("0.2.0") + versionSource("0.2.0")],
  ])("fails and writes nothing when FACTA_VERSION is %s", async (_case, versionFile) => {
    const root = await workspace({ versionFile });
    await expect(setVersions(root, "0.3.0")).rejects.toThrow(/exactly once/);
    expect(await versionOf(root, "protocol")).toBe("0.2.0");
  });

  it("fails and writes nothing when a manifest has no version", async () => {
    const root = await workspace({ manifests: { facta: { version: undefined } } });
    await expect(setVersions(root, "0.3.0")).rejects.toThrow(/packages\/facta\/package\.json/);
    expect(await versionOf(root, "protocol")).toBe("0.2.0");
  });
});
