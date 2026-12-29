import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cacheModel, seedModel, type ModelCacheOptions } from "./model-cache.ts";

describe("the sync E2E's model cache", () => {
  let dir = "";
  let options: ModelCacheOptions;
  const at = (...path: string[]): string => join(dir, ...path);
  const list = async (path: string): Promise<string[]> => (await readdir(path)).sort();

  async function file(path: string, text: string): Promise<void> {
    await mkdir(at(path, ".."), { recursive: true });
    await writeFile(at(path), text);
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "models-test-"));
    options = { root: at("cache"), manifest: at("manifest.ts"), fixed: undefined };
    await file("manifest.ts", "revision one");
    await file("downloaded/weights", "one");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  /** The files a new home gets before `init`. */
  async function seeded(home: string): Promise<string | null> {
    await seedModel(at(home), options);
    return readFile(at(home, "weights"), "utf8").catch(() => null);
  }

  it("keeps a download for the next home, in a folder named after the manifest", async () => {
    expect(await seeded("first")).toBeNull();
    await cacheModel(at("downloaded"), options);
    expect(await list(options.root)).toEqual([expect.stringMatching(/^models-[0-9a-f]{12}$/)]);
    expect(await seeded("second")).toBe("one");
  });

  it("is replaced once when the manifest changes", async () => {
    await cacheModel(at("downloaded"), options);
    const before = await list(options.root);
    await file("manifest.ts", "revision two");
    expect(await seeded("first")).toBeNull();
    await file("downloaded/weights", "two");
    await cacheModel(at("downloaded"), options);
    const after = await list(options.root);
    expect(after).toHaveLength(1);
    expect(after).not.toEqual(before);
    expect(await seeded("second")).toBe("two");
  });

  it("removes only old models-* folders of its own folder, and follows no link", async () => {
    await file("outside/kept", "kept");
    await file("cache/models-old/weights", "old");
    await file("cache/other/weights", "other");
    await file("cache/models-a-file", "a file");
    await file("models-sibling/weights", "sibling");
    await symlink(at("outside"), at("cache/models-link"), "junction");
    await symlink(at("outside"), at("cache/models-old/link"), "junction");
    await cacheModel(at("downloaded"), options);
    const current = expect.stringMatching(/^models-[0-9a-f]{12}$/);
    const left = await list(options.root);
    expect(left).toHaveLength(4);
    expect(left).toEqual(expect.arrayContaining([current, "models-a-file", "models-link", "other"]));
    expect(await list(at("outside"))).toEqual(["kept"]);
    expect(await list(at("models-sibling"))).toEqual(["weights"]);
  });

  it("removes nothing when its folder is itself a link", async () => {
    await file("elsewhere/models-old/weights", "old");
    await symlink(at("elsewhere"), options.root, "junction");
    await cacheModel(at("downloaded"), options);
    expect(await list(at("elsewhere"))).toContain("models-old");
  });

  it("uses exactly FACTA_E2E_MODELS when set, and removes nothing", async () => {
    options = { ...options, fixed: at("cache/models-given") };
    await file("cache/models-old/weights", "old");
    await cacheModel(at("downloaded"), options);
    expect(await list(options.root)).toEqual(["models-given", "models-old"]);
    expect(await seeded("first")).toBe("one");
  });
});
