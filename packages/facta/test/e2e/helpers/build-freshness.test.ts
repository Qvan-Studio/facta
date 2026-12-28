import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertBuilt } from "./build-freshness.ts";

const BUNDLE = "packages/facta/dist/hook-bundle.js";
const BUILT_AT = 1_800_000_000;

describe("the build the sync E2E installs", () => {
  let repo = "";

  async function file(path: string, modifiedAt: number): Promise<void> {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), "");
    await utimes(join(repo, path), modifiedAt, modifiedAt);
  }

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "built-"));
    for (const name of ["facta", "protocol", "relay"]) await file(`packages/${name}/src/deep/er/index.ts`, BUILT_AT - 10);
  });
  afterEach(() => rm(repo, { recursive: true, force: true }));

  it("must exist, also in CI", async () => {
    for (const isCI of [false, true]) await expect(assertBuilt(repo, isCI)).rejects.toThrow("run bun run build first");
  });

  it("is accepted when no source is newer", async () => {
    await file(BUNDLE, BUILT_AT);
    await expect(assertBuilt(repo, false)).resolves.toBeUndefined();
  });

  it.each(["facta", "protocol", "relay"])("is refused when a source of %s is newer", async (name) => {
    await file(BUNDLE, BUILT_AT);
    await file(`packages/${name}/src/deep/er/index.ts`, BUILT_AT + 10);
    await expect(assertBuilt(repo, false)).rejects.toThrow("run bun run build first");
  });

  it("is not compared in CI, where a checkout sets all times", async () => {
    await file(BUNDLE, BUILT_AT);
    await file("packages/facta/src/new.ts", BUILT_AT + 10);
    await expect(assertBuilt(repo, true)).resolves.toBeUndefined();
  });
});
