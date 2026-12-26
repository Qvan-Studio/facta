import { cp, mkdir, readdir, readFile, readlink, stat, symlink, writeFile } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ExecResult } from "../../../src/cli/exec.ts";
import {
  installVersion,
  isComplete,
  readInstallJson,
  type InstallDeps,
  type InstallVersionOptions,
} from "../../../src/cli/install/copy-version.ts";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { renderLauncher } from "../../../src/cli/install/launchers.ts";
import { findPackageSource } from "../../../src/cli/install/package-source.ts";
import { resolveInstalledHome } from "../../../src/home/installed-home.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { ENTRY, FACTA_DIR, factaPkg, pkg, writeTree } from "./fake-tree.ts";

const posix = process.platform !== "win32";
const codedError = (code: string): Error => Object.assign(new Error(code), { code });

describe("installVersion", () => {
  const makeDir = useTempDirs();

  async function fixture(extra: Record<string, unknown> = {}) {
    const tree = await makeDir();
    await writeTree(tree, {
      ...factaPkg({ dependencies: { a: "1" } }),
      ...pkg("node_modules/a"),
      ...pkg("node_modules/unrelated"),
      ...extra,
    });
    const source = await findPackageSource(join(tree, ENTRY));
    const home = await makeDir();
    const layout = installLayout(home);
    const install = { factaHome: home, nodePath: process.execPath, installedAt: "2026-01-02T03:04:05.000Z" };
    const options: InstallVersionOptions = { source, layout, install, launcher: renderLauncher({ platform: process.platform, ownNode: false, ...install }), node: null };
    return { tree, home, layout, options, versionDir: layout.versionDir("0.1.0") };
  }

  it("writes the closure, install.json, this platform's launcher and .complete", async () => {
    const { home, options, versionDir } = await fixture();
    await installVersion(options);
    expect((await readdir(join(versionDir, "node_modules"))).sort()).toEqual(["@qvan-studio", "a"]);
    expect(await readFile(join(versionDir, "node_modules/a/index.js"), "utf8")).toBe("// node_modules/a");
    expect(await readInstallJson(versionDir)).toEqual({ version: "0.1.0", sourceKind: "hoisted", ...options.install });
    const name = posix ? "facta" : "facta.cmd";
    expect(await readdir(join(versionDir, "bin"))).toEqual([name]);
    expect(await readFile(join(versionDir, "bin", name), "utf8")).toBe(options.launcher.content);
    if (posix) expect((await stat(join(versionDir, "bin/facta"))).mode & 0o777).toBe(0o755);
    expect(await isComplete(versionDir)).toBe(true);
    expect(await readdir(join(home, "versions"))).toEqual(["0.1.0"]);
    expect(await resolveInstalledHome(join(versionDir, ENTRY))).toBe(home);
  });

  it("skips .bin folders", async () => {
    const { options, versionDir } = await fixture({ [`${FACTA_DIR}/node_modules/.bin/tool`]: "#!/bin/sh" });
    await installVersion(options);
    expect(existsSync(join(versionDir, FACTA_DIR, "node_modules/.bin"))).toBe(false);
    expect(existsSync(join(versionDir, FACTA_DIR, "node_modules"))).toBe(true);
  });

  const NESTED = `${FACTA_DIR}/node_modules`;

  it("leaves what Facta does not need out of a nested copy", async () => {
    const { options, versionDir } = await fixture({
      ...factaPkg({ dependencies: { transformers: "1" } }),
      ...pkg(`${NESTED}/transformers`, { dependencies: { "onnxruntime-web": "1", a: "1" } }),
      ...pkg(`${NESTED}/onnxruntime-web`, { dependencies: { "only-web": "1" } }),
      ...pkg(`${NESTED}/only-web`),
      ...pkg(`${NESTED}/a`),
      ...pkg(`${NESTED}/a/node_modules/unused`),
    });
    await installVersion(options);
    expect((await readdir(join(versionDir, NESTED))).sort()).toEqual(["a", "transformers"]);
    expect(existsSync(join(versionDir, NESTED, "a/node_modules/unused"))).toBe(false);
  });

  it("leaves an unneeded scoped package out and keeps a needed one of the same scope", async () => {
    const { options, versionDir } = await fixture({
      ...factaPkg({ dependencies: { "@scope/used": "1" } }),
      ...pkg(`${NESTED}/@scope/used`),
      ...pkg(`${NESTED}/@scope/unused`),
    });
    await installVersion(options);
    expect(await readdir(join(versionDir, NESTED, "@scope"))).toEqual(["used"]);
  });

  it("copies a node_modules folder that a package ships among its own files", async () => {
    const shipped = `${NESTED}/transformers/dist/node_modules/x/index.js`;
    const { options, versionDir } = await fixture({
      ...factaPkg({ dependencies: { transformers: "1" } }),
      ...pkg(`${NESTED}/transformers`),
      [shipped]: "// shipped",
    });
    await installVersion(options);
    expect(await readFile(join(versionDir, shipped), "utf8")).toBe("// shipped");
  });

  const ORT = "node_modules/onnxruntime-node";
  const BINDINGS = ["darwin/arm64", "darwin/x64", "linux/x64", "win32/arm64", "win32/x64"];

  it.each([
    ["darwin", "arm64"],
    ["win32", "x64"],
    ["linux", "x64"],
  ] as const)("copies only the %s/%s onnxruntime binary", async (platform, arch) => {
    const binaries = Object.fromEntries(
      BINDINGS.map((dir) => [`${ORT}/bin/napi-v6/${dir}/onnxruntime_binding.node`, dir]),
    );
    const { options, versionDir } = await fixture({
      ...factaPkg({ dependencies: { "onnxruntime-node": "1" } }),
      ...pkg(ORT),
      ...binaries,
      [`${ORT}/dist/linux/keep.js`]: "// not a binary directory",
    });
    await installVersion(options, { platform, arch });
    const napi = join(versionDir, ORT, "bin/napi-v6");
    const copied = (await readdir(napi, { recursive: true })).map((path) => path.replaceAll("\\", "/"));
    expect(copied.filter((path) => path.endsWith(".node"))).toEqual([`${platform}/${arch}/onnxruntime_binding.node`]);
    expect((await readdir(napi)).sort()).toEqual([platform]);
    expect(existsSync(join(versionDir, ORT, "dist/linux/keep.js"))).toBe(true);
    expect(existsSync(join(versionDir, ORT, "index.js"))).toBe(true);
  });

  it("leaves out the GPU libraries that onnxruntime-node's install script downloads", async () => {
    const napi = `${ORT}/bin/napi-v6/linux/x64`;
    const names = ["onnxruntime_binding.node", "libonnxruntime.so.1", "libonnxruntime_providers_cuda.so", "libonnxruntime_providers_shared.so"];
    const { options, versionDir } = await fixture({
      ...factaPkg({ dependencies: { "onnxruntime-node": "1" } }),
      ...pkg(ORT),
      ...Object.fromEntries(names.map((name) => [`${napi}/${name}`, name])),
    });
    await installVersion(options, { platform: "linux", arch: "x64" });
    expect((await readdir(join(versionDir, napi))).sort()).toEqual(["libonnxruntime.so.1", "onnxruntime_binding.node"]);
  });

  it("asks for a clone where the file system can make one", async () => {
    const { options } = await fixture();
    const modes: unknown[] = [];
    const copy: InstallDeps["copy"] = async (from, to, opts) => {
      modes.push(opts?.mode);
      await cp(from, to, opts);
    };
    await installVersion(options, { copy });
    expect(modes).toEqual([constants.COPYFILE_FICLONE, constants.COPYFILE_FICLONE]);
  });

  it.runIf(posix)("keeps a relative link inside a package and drops one that leaves it", async () => {
    const { tree, options, versionDir } = await fixture();
    const a = join(tree, "node_modules/a");
    await symlink("index.js", join(a, "alias.js"));
    await symlink("../unrelated/index.js", join(a, "out.js"));
    await symlink(join(a, "index.js"), join(a, "absolute.js"));
    await installVersion(options);
    const copied = join(versionDir, "node_modules/a");
    expect((await readdir(copied)).sort()).toEqual(["alias.js", "index.js", "package.json"]);
    expect(await readlink(join(copied, "alias.js"))).toBe("index.js");
  });

  it("does nothing when the version is already complete", async () => {
    const { options, versionDir } = await fixture();
    await installVersion(options);
    await writeFile(join(versionDir, "marker"), "kept");
    await installVersion(options);
    expect(await readFile(join(versionDir, "marker"), "utf8")).toBe("kept");
  });

  it("replaces a version directory that has no .complete", async () => {
    const { options, versionDir } = await fixture();
    await mkdir(versionDir, { recursive: true });
    await writeFile(join(versionDir, "half"), "");
    await installVersion(options);
    expect(await isComplete(versionDir)).toBe(true);
    expect(existsSync(join(versionDir, "half"))).toBe(false);
  });

  /** A kill at this moment leaves the disk as it is now, so nothing on it may look installed. */
  it("shows no version and no .complete while the copy is still running", async () => {
    const { home, options, versionDir } = await fixture();
    const seen: unknown[] = [];
    const copy: InstallDeps["copy"] = async (from, to, opts) => {
      const [temp] = await readdir(join(home, "versions"));
      seen.push({
        temp: temp?.startsWith("0.1.0.tmp-"),
        final: existsSync(versionDir),
        complete: await isComplete(join(home, "versions", temp as string)),
      });
      await cp(from, to, opts);
    };
    await installVersion(options, { copy });
    expect(seen).toEqual([
      { temp: true, final: false, complete: false },
      { temp: true, final: false, complete: false },
    ]);
  });

  it("writes .complete last, before the one rename that publishes the version", async () => {
    const { options, versionDir } = await fixture();
    let beforeRename: unknown;
    const rename: InstallDeps["rename"] = async (from) => {
      beforeRename = {
        files: (await readdir(from)).sort(),
        final: existsSync(versionDir),
      };
      throw codedError("ENOSPC");
    };
    await expect(installVersion(options, { rename })).rejects.toThrow("ENOSPC");
    expect(beforeRename).toEqual({ files: [".complete", "bin", "install.json", "node_modules"], final: false });
  });

  it("leaves nothing behind when the copy fails", async () => {
    const { home, options } = await fixture();
    const copy = (): Promise<void> => Promise.reject(codedError("ENOSPC"));
    await expect(installVersion(options, { copy })).rejects.toThrow("ENOSPC");
    expect(await readdir(join(home, "versions"))).toEqual([]);
  });

  it.each(["EPERM", "EBUSY", "EACCES"])("retries the rename on Windows after %s", async (code) => {
    const { options, versionDir } = await fixture();
    let calls = 0;
    const { rename: realRename } = await import("node:fs/promises");
    const rename: InstallDeps["rename"] = async (from, to) => {
      if (++calls < 3) throw codedError(code);
      await realRename(from, to);
    };
    await installVersion(options, { platform: "win32", rename, sleep: () => Promise.resolve() });
    expect(calls).toBe(3);
    expect(await isComplete(versionDir)).toBe(true);
  });

  it.each([
    ["win32", "EPERM", 16],
    ["win32", "ENOSPC", 1],
    ["linux", "EPERM", 1],
  ] as const)("on %s gives up on %s after %i attempts", async (platform, code, attempts) => {
    const { options } = await fixture();
    let calls = 0;
    const rename = (): Promise<void> => {
      calls += 1;
      return Promise.reject(codedError(code));
    };
    await expect(installVersion(options, { platform, rename, sleep: () => Promise.resolve() })).rejects.toThrow(code);
    expect(calls).toBe(attempts);
  });

  it("gives a virus scanner more than ten seconds on Windows", async () => {
    const { options } = await fixture();
    let waited = 0;
    const sleep = (ms: number): Promise<void> => {
      waited += ms;
      return Promise.resolve();
    };
    const rename = (): Promise<void> => Promise.reject(codedError("EPERM"));
    await expect(installVersion(options, { platform: "win32", rename, sleep })).rejects.toThrow("EPERM");
    expect(waited).toBeGreaterThan(10_000);
  });

  it("does not remove a version another init published while this one was copying", async () => {
    const { home, options, versionDir } = await fixture();
    const copy: InstallDeps["copy"] = async (from, to, opts) => {
      await cp(from, to, opts);
      await mkdir(versionDir, { recursive: true });
      await writeFile(join(versionDir, "theirs"), "");
      await writeFile(join(versionDir, ".complete"), "");
    };
    await installVersion(options, { copy });
    expect((await readdir(versionDir)).sort()).toEqual([".complete", "theirs"]);
    expect(await readdir(join(home, "versions"))).toEqual(["0.1.0"]);
  });

  it("accepts a complete version that another init published meanwhile", async () => {
    const { home, options, versionDir } = await fixture();
    const rename = async (): Promise<void> => {
      await mkdir(versionDir, { recursive: true });
      await writeFile(join(versionDir, ".complete"), "");
      throw codedError("ENOTEMPTY");
    };
    await installVersion(options, { rename });
    expect(await readdir(join(home, "versions"))).toEqual(["0.1.0"]);
  });
});

describe("installVersion with Facta's own Node", () => {
  const makeDir = useTempDirs();
  const binary = join("bin", posix ? "node" : "node.exe");

  async function fixture() {
    const tree = await makeDir();
    await writeTree(tree, { ...factaPkg({ dependencies: { a: "1" } }), ...pkg("node_modules/a") });
    const source = await findPackageSource(join(tree, ENTRY));
    const home = await makeDir();
    const layout = installLayout(home);
    const install = { factaHome: home, nodePath: join(layout.current, binary), installedAt: "2026-01-02T03:04:05.000Z" };
    const from = join(tree, "fake-node");
    await writeFile(from, "made-up binary", { mode: 0o600 });
    const launcher = renderLauncher({ platform: process.platform, ownNode: true, ...install });
    const options: InstallVersionOptions = { source, layout, install, launcher, node: { from, version: "24.12.0" } };
    return { home, options, versionDir: layout.versionDir("0.1.0") };
  }

  const answering =
    (result: ExecResult): InstallDeps["exec"] =>
    () =>
      Promise.resolve(result);

  it("copies it, makes it executable and starts it before the version counts", async () => {
    const { options, versionDir } = await fixture();
    const started: unknown[] = [];
    const exec: InstallDeps["exec"] = async (program, args, opts) => {
      const dir = join(program, "..", "..");
      started.push({
        binary: program.endsWith(binary),
        content: await readFile(program, "utf8"),
        args,
        opts,
        complete: existsSync(join(dir, ".complete")),
        published: existsSync(versionDir),
      });
      return { code: 0, stdout: "24.12.0\n", stderr: "" };
    };
    await installVersion(options, { exec });
    expect(started).toEqual([
      { binary: true, content: "made-up binary", args: ["-p", "process.versions.node"], opts: { timeoutMs: 10_000 }, complete: false, published: false },
    ]);
    expect(await readFile(join(versionDir, binary), "utf8")).toBe("made-up binary");
    if (posix) expect((await stat(join(versionDir, binary))).mode & 0o777).toBe(0o755);
    expect(await isComplete(versionDir)).toBe(true);
  });

  it.each([
    ["reports another version", { code: 0, stdout: "22.0.0\n", stderr: "" }, "it reported Node 22.0.0, not 24.12.0"],
    ["does not load", { code: 134, stdout: "", stderr: "dyld: Library not loaded: libnode\n  more\n" }, "dyld: Library not loaded: libnode"],
    ["exits without a word", { code: 3, stdout: "", stderr: "" }, "it exited with code 3"],
    ["is killed", { code: null, stdout: "", stderr: "" }, "it did not finish"],
  ])("leaves nothing behind when the copy %s", async (_name, result, reason) => {
    const { home, options } = await fixture();
    await expect(installVersion(options, { exec: answering(result) })).rejects.toThrow(
      `Facta's copy of Node did not start: ${reason}. Run init again with --system-node to use your own Node.`,
    );
    expect(await readdir(join(home, "versions"))).toEqual([]);
  });

  it("copies and starts nothing without a Node to copy", async () => {
    const { options, versionDir } = await fixture();
    const exec = vi.fn<InstallDeps["exec"]>();
    await installVersion({ ...options, node: null }, { exec });
    expect(existsSync(join(versionDir, binary))).toBe(false);
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("isComplete", () => {
  const makeDir = useTempDirs();

  it("needs a .complete file", async () => {
    const dir = await makeDir();
    expect(await isComplete(dir)).toBe(false);
    await mkdir(join(dir, ".complete"));
    expect(await isComplete(dir)).toBe(false);
    const other = await makeDir();
    await writeFile(join(other, ".complete"), "");
    expect(await isComplete(other)).toBe(true);
  });
});
