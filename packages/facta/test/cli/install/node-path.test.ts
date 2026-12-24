import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { chooseNode, isSelfContained, stableNodePath } from "../../../src/cli/install/node-path.ts";
import { nodeIn } from "../../../src/home/install-paths.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const CELLAR = "/opt/homebrew/Cellar/node/24.12.0/bin/node";
const OPT = "/opt/homebrew/opt/node/bin/node";

/** A file system where each key resolves to its value; anything else does not exist. */
const links =
  (table: Record<string, string>) =>
  (path: string): Promise<string> => {
    const target = table[path];
    return target === undefined ? Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" })) : Promise.resolve(target);
  };

describe("stableNodePath", () => {
  it("uses Homebrew's opt link for a Cellar Node", async () => {
    expect(await stableNodePath(CELLAR, links({ [CELLAR]: CELLAR, [OPT]: CELLAR }))).toBe(OPT);
  });

  it("works for a versioned formula under another prefix", async () => {
    const cellar = "/home/linuxbrew/.linuxbrew/Cellar/node@24/24.12.0_1/bin/node";
    const opt = "/home/linuxbrew/.linuxbrew/opt/node@24/bin/node";
    expect(await stableNodePath(cellar, links({ [cellar]: cellar, [opt]: cellar }))).toBe(opt);
  });

  it("keeps the Cellar path when the opt link points to another version", async () => {
    const other = "/opt/homebrew/Cellar/node/25.0.0/bin/node";
    expect(await stableNodePath(CELLAR, links({ [CELLAR]: CELLAR, [OPT]: other }))).toBe(CELLAR);
  });

  it("keeps the Cellar path when there is no opt link", async () => {
    expect(await stableNodePath(CELLAR, links({ [CELLAR]: CELLAR }))).toBe(CELLAR);
  });

  it.each([
    "/usr/local/bin/node",
    "/Users/alex/.nvm/versions/node/v24.12.0/bin/node",
    "C:\\Program Files\\nodejs\\node.exe",
    "/opt/homebrew/Cellar/node/24.12.0/libexec/bin/node",
  ])("leaves %s as it is", async (path) => {
    // A realpath that would accept anything: only the Cellar shape may be rewritten.
    expect(await stableNodePath(path, () => Promise.resolve("same"))).toBe(path);
  });
});

describe("isSelfContained", () => {
  it.each([false, 0, "false", undefined])("is true when every node_shared variable is %j", (value) => {
    expect(isSelfContained({ node_shared: value, node_shared_zlib: false, node_use_openssl: true })).toBe(true);
  });

  it.each([true, 1, "true", "yes", null])("is false when one node_shared variable is %j", (value) => {
    expect(isSelfContained({ node_shared: false, node_shared_zlib: value })).toBe(false);
  });

  // Official builds of Node 26 list include directories and libraries beside the flags.
  it("is true when the lists beside the flags are empty, and false when one is not", () => {
    const flags = { node_shared: "false", node_shared_zlib: "false", node_shared_openssl_include_dirs: [] };
    expect(isSelfContained({ ...flags, node_shared_zlib_include_dirs: [] })).toBe(true);
    expect(isSelfContained({ ...flags, node_shared_zlib_include_dirs: ["/opt/zlib/include"] })).toBe(false);
  });

  it("is false when there is no node_shared variable to judge by", () => {
    expect(isSelfContained({})).toBe(false);
    expect(isSelfContained({ node_use_openssl: true })).toBe(false);
  });
});

describe("chooseNode", () => {
  const makeDir = useTempDirs();

  /** A home, and a small file standing in for the running Node. */
  async function setup() {
    const root = await makeDir();
    const layout = installLayout(join(root, "home"));
    const execPath = join(root, "node");
    await writeFile(execPath, "made-up binary");
    const input = { layout, version: "0.1.0", execPath, variables: { node_shared: false }, systemNode: false, platform: process.platform };
    return { root, layout, execPath, input };
  }

  async function install(dir: string, ownNode: boolean): Promise<void> {
    await mkdir(join(dir, "bin"), { recursive: true });
    if (ownNode) await writeFile(nodeIn(dir), "");
    await writeFile(join(dir, ".complete"), "");
  }

  it("copies a self-contained Node and runs it through current", async () => {
    const { layout, execPath, input } = await setup();
    expect(await chooseNode(input)).toEqual({ nodePath: nodeIn(layout.current), copyFrom: await realpath(execPath) });
  });

  it.runIf(process.platform !== "win32")("copies what a linked execPath leads to", async () => {
    const { root, execPath, input } = await setup();
    const link = join(root, "linked-node");
    await symlink(execPath, link);
    expect((await chooseNode({ ...input, execPath: link })).copyFrom).toBe(await realpath(execPath));
  });

  it.each([
    ["is linked to shared libraries", { variables: { node_shared: true } }],
    ["was asked for with --system-node", { systemNode: true }],
  ])("uses the running Node itself when it %s", async (_name, change) => {
    const { execPath, input } = await setup();
    expect(await chooseNode({ ...input, ...change })).toEqual({ nodePath: execPath, copyFrom: null });
  });

  it.each([false, true])("keeps the installed version's own Node (--system-node %s)", async (systemNode) => {
    const { layout, input } = await setup();
    await install(layout.versionDir("0.1.0"), true);
    const choice = await chooseNode({ ...input, systemNode, variables: { node_shared: true } });
    expect(choice).toEqual({ nodePath: nodeIn(layout.current), copyFrom: null });
  });

  it("uses the running Node for an installed version without its own", async () => {
    const { layout, execPath, input } = await setup();
    await install(layout.versionDir("0.1.0"), false);
    expect(await chooseNode(input)).toEqual({ nodePath: execPath, copyFrom: null });
  });

  it("copies again for another version, whatever the installed one holds", async () => {
    const { layout, execPath, input } = await setup();
    await install(layout.versionDir("0.1.0"), true);
    expect((await chooseNode({ ...input, version: "0.2.0" })).copyFrom).toBe(await realpath(execPath));
  });

  it("ignores the Node of a version that is not complete", async () => {
    const { layout, execPath, input } = await setup();
    await mkdir(join(layout.versionDir("0.1.0"), "bin"), { recursive: true });
    await writeFile(nodeIn(layout.versionDir("0.1.0")), "");
    expect((await chooseNode(input)).copyFrom).toBe(await realpath(execPath));
  });
});
