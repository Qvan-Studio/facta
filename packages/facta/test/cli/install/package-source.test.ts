import { symlink, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findPackageSource, InstallSourceError } from "../../../src/cli/install/package-source.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { ENTRY, factaPkg, pkg, writeTree } from "./fake-tree.ts";

const NOT_PUBLISHED = "facta init must run from the published package: npx --ignore-scripts @qvan-studio/facta init";
const LINKED = "Facta was installed by a package manager that links packages. Run npx --ignore-scripts @qvan-studio/facta init.";

describe("findPackageSource", () => {
  const makeDir = useTempDirs();

  async function tree(files: Record<string, unknown>): Promise<string> {
    const root = await makeDir();
    await writeTree(root, files);
    return root;
  }
  const source = (root: string) => findPackageSource(join(root, ENTRY));
  const listed = async (root: string): Promise<string[]> =>
    (await source(root)).directories.map((dir) => dir.replaceAll("\\", "/")).sort();

  it("takes the closure from a hoisted tree and leaves unrelated siblings alone", async () => {
    // A project install: the project's own packages sit next to Facta's dependencies.
    const root = await tree({
      "package.json": { name: "acme-widgets", dependencies: { react: "1", "@qvan-studio/facta": "1" } },
      ...factaPkg({ dependencies: { a: "1", "@scope/b": "1" } }),
      ...pkg("node_modules/a", { dependencies: { c: "1" } }),
      ...pkg("node_modules/@scope/b", { dependencies: { c: "1" } }),
      ...pkg("node_modules/c", { dependencies: { a: "1" } }), // a cycle
      ...pkg("node_modules/react"),
      ...pkg("node_modules/@scope/other"),
    });
    const found = await source(root);
    expect(await listed(root)).toEqual(["node_modules/@qvan-studio/facta", "node_modules/@scope/b", "node_modules/a", "node_modules/c"]);
    expect(found).toMatchObject({ version: "0.1.0", sourceKind: "hoisted" });
    expect(found.pkgRoot).toBe(join(found.baseDir, "node_modules", "@qvan-studio", "facta"));
  });

  it("copies only the package when every dependency is nested inside it", async () => {
    const facta = "node_modules/@qvan-studio/facta";
    const root = await tree({
      ...factaPkg({ dependencies: { a: "1" } }),
      ...pkg(`${facta}/node_modules/a`, { dependencies: { b: "1" } }),
      ...pkg(`${facta}/node_modules/b`),
      ...pkg("node_modules/a"), // another global package's
    });
    expect(await listed(root)).toEqual([facta]);
    expect((await source(root)).sourceKind).toBe("nested");
  });

  it("resolves a conflicting nested version the way Node does", async () => {
    const facta = "node_modules/@qvan-studio/facta";
    const root = await tree({
      ...factaPkg({ dependencies: { a: "1", b: "1" } }),
      ...pkg(`${facta}/node_modules/a`, { version: "2.0.0", dependencies: { c: "1", d: "1" } }),
      ...pkg(`${facta}/node_modules/a/node_modules/c`),
      ...pkg("node_modules/a", { dependencies: { "only-v1": "1" } }),
      ...pkg("node_modules/only-v1"),
      ...pkg("node_modules/b", { dependencies: { d: "2" } }),
      ...pkg("node_modules/b/node_modules/d"),
      ...pkg("node_modules/c"),
      ...pkg("node_modules/d"),
    });
    // a and its c are inside facta; a's d and b are hoisted; b brings its own d.
    expect(await listed(root)).toEqual([facta, "node_modules/b", "node_modules/d"]);
    expect((await source(root)).sourceKind).toBe("hoisted");
  });

  it("skips a missing optional or peer dependency and follows a present one", async () => {
    const root = await tree({
      ...factaPkg({
        dependencies: { a: "1", both: "1" },
        optionalDependencies: { "other-platform": "1", both: "1", here: "1" },
        peerDependencies: { "no-peer": "1", peer: "1" },
      }),
      ...pkg("node_modules/a"),
      ...pkg("node_modules/here"),
      ...pkg("node_modules/peer"),
    });
    expect(await listed(root)).toEqual(["node_modules/@qvan-studio/facta", "node_modules/a", "node_modules/here", "node_modules/peer"]);
  });

  it("leaves onnxruntime-web and what only it needs out: Node never loads it", async () => {
    const root = await tree({
      ...factaPkg({ dependencies: { transformers: "1" } }),
      ...pkg("node_modules/transformers", { dependencies: { "onnxruntime-web": "1", a: "1" } }),
      ...pkg("node_modules/onnxruntime-web", { dependencies: { "only-web": "1" } }),
      ...pkg("node_modules/only-web"),
      ...pkg("node_modules/a"),
    });
    expect(await listed(root)).toEqual(["node_modules/@qvan-studio/facta", "node_modules/a", "node_modules/transformers"]);
  });

  it("lists every needed package, also those inside another", async () => {
    const facta = "node_modules/@qvan-studio/facta";
    const root = await tree({
      ...factaPkg({ dependencies: { transformers: "1" } }),
      ...pkg(`${facta}/node_modules/transformers`, { dependencies: { "onnxruntime-web": "1", a: "1" } }),
      ...pkg(`${facta}/node_modules/onnxruntime-web`, { dependencies: { "only-web": "1" } }),
      ...pkg(`${facta}/node_modules/only-web`),
      ...pkg(`${facta}/node_modules/a`),
    });
    const found = await source(root);
    expect(found.packages.map((dir) => dir.replaceAll("\\", "/")).sort()).toEqual([
      facta,
      `${facta}/node_modules/a`,
      `${facta}/node_modules/transformers`,
    ]);
    expect(await listed(root)).toEqual([facta]);
  });

  it("names a missing required dependency and who needs it", async () => {
    const root = await tree({ ...factaPkg({ dependencies: { a: "1" } }), ...pkg("node_modules/a", { dependencies: { gone: "1" } }) });
    const failed = source(root);
    await expect(failed).rejects.toBeInstanceOf(InstallSourceError);
    await expect(failed).rejects.toThrow('The dependency "gone" of "a" is missing. Run npx --ignore-scripts @qvan-studio/facta init again.');
  });

  it("does not look above the directory that holds node_modules", async () => {
    const root = await tree({ ...factaPkg({ dependencies: { a: "1" } }, "project/node_modules/@qvan-studio/facta"), ...pkg("node_modules/a") });
    await expect(findPackageSource(join(root, "project", ENTRY))).rejects.toThrow('"a"');
  });

  it("refuses a dependency that is a link out of the tree", async () => {
    const root = await tree({ ...factaPkg({ dependencies: { a: "1" } }) });
    const store = await tree(pkg("node_modules/a"));
    await symlink(join(store, "node_modules", "a"), join(root, "node_modules", "a"), "junction");
    await expect(source(root)).rejects.toThrow(LINKED);
  });

  it("refuses a dependency that is a link inside the tree", async () => {
    const root = await tree({ ...factaPkg({ dependencies: { a: "1" } }), ...pkg("node_modules/.store/a") });
    await symlink(join(root, "node_modules", ".store", "a"), join(root, "node_modules", "a"), "junction");
    await expect(source(root)).rejects.toThrow(LINKED);
  });

  it("refuses a source checkout, even one linked into node_modules", async () => {
    const root = await tree(factaPkg({}, "packages/facta"));
    await expect(findPackageSource(join(root, "packages/facta/bin/facta.js"))).rejects.toThrow(NOT_PUBLISHED);
    await mkdir(join(root, "node_modules", "@qvan-studio"), { recursive: true });
    await symlink(join(root, "packages", "facta"), join(root, "node_modules", "@qvan-studio", "facta"), "junction");
    await expect(source(root)).rejects.toThrow(NOT_PUBLISHED);
  });

  it("refuses a package directory that is not inside node_modules", async () => {
    const root = await tree(factaPkg({ version: "0.1.0", name: "@qvan-studio/facta" }, "vendor/@qvan-studio/facta"));
    await expect(findPackageSource(join(root, "vendor/@qvan-studio/facta/bin/facta.js"))).rejects.toThrow(NOT_PUBLISHED);
  });

  it("refuses an entry that is missing or belongs to no Facta package", async () => {
    const root = await tree({ ...pkg("node_modules/a") });
    await expect(findPackageSource(join(root, "node_modules/a/index.js"))).rejects.toThrow(NOT_PUBLISHED);
    await rm(join(root, "node_modules"), { recursive: true });
    await expect(source(root)).rejects.toThrow(NOT_PUBLISHED);
  });

  it("refuses a version that cannot name a directory", async () => {
    const root = await tree(factaPkg({ version: "../../x" }));
    await expect(source(root)).rejects.toThrow(InstallSourceError);
  });
});
