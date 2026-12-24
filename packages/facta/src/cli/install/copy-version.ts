import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, cp, lstat, mkdir, readlink, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { COMPLETE_FILE, INSTALL_JSON_FILE, nodeIn } from "../../home/install-paths.ts";
import { writeFileAtomic } from "../../home/secure-fs.ts";
import type { InstallJson } from "../../home/installed-home.ts";
import { exec, type Exec, type ExecResult } from "../exec.ts";
import type { InstallLayout } from "./layout.ts";
import type { Launcher } from "./launchers.ts";
import type { PackageSource } from "./package-source.ts";

export { readInstallJson, type InstallJson } from "../../home/installed-home.ts";

/*
 * Writes a version into `versions/<v>.tmp-<random>` and renames it, so a killed init never leaves a
 * version directory that looks complete.
 */

export interface InstallVersionOptions {
  readonly source: PackageSource;
  readonly layout: InstallLayout;
  /** install.json without the fields the source already knows. */
  readonly install: Pick<InstallJson, "factaHome" | "nodePath" | "installedAt">;
  readonly launcher: Launcher;
  /** The Node binary to copy into the version, and the version it must report; null for none. */
  readonly node: { readonly from: string; readonly version: string } | null;
}

export interface InstallDeps {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly copy: typeof cp;
  readonly rename: typeof rename;
  readonly exec: Exec;
  readonly sleep: (ms: number) => Promise<void>;
}

const REAL_DEPS: InstallDeps = {
  platform: process.platform,
  arch: process.arch,
  copy: cp,
  rename,
  exec,
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};

/** Virus scanners hold freshly written files open on Windows for a moment. */
const BUSY_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_ATTEMPTS = 6;
const RENAME_WAIT_MS = 100;
const NODE_CHECK_TIMEOUT_MS = 10_000;

/** True when `dir` holds a finished version. */
export async function isComplete(dir: string): Promise<boolean> {
  try {
    return (await lstat(join(dir, COMPLETE_FILE))).isFile();
  } catch {
    return false;
  }
}

/** onnxruntime-node ships every platform's binary (about 200 MB) as `bin/napi-v6/<platform>/<arch>`. */
const ORT_BINARY = /\/node_modules\/onnxruntime-node\/bin\/napi-v\d+\/([^/]+)(?:\/([^/]+))?$/;

function isOtherPlatform(path: string, { platform, arch }: Pick<InstallDeps, "platform" | "arch">): boolean {
  const match = ORT_BINARY.exec(path.replaceAll("\\", "/"));
  return match !== null && (match[1] !== platform || (match[2] !== undefined && match[2] !== arch));
}

/**
 * A package folder in a needed package's own `node_modules` that Facta does not need. One deeper in
 * a package's files is that package's content.
 */
function isUnneededPackage(path: string, needed: ReadonlySet<string>): boolean {
  const scoped = basename(dirname(path)).startsWith("@");
  const modules = scoped ? dirname(dirname(path)) : dirname(path);
  if (basename(modules) !== "node_modules" || !needed.has(dirname(modules))) return false;
  if (!scoped && basename(path).startsWith("@")) return false; // a scope: its packages are checked
  return !needed.has(path);
}

/**
 * Skips `node_modules/.bin`, packages Facta does not need, other platforms' binaries, and any link
 * that would not resolve inside the copied package.
 */
function packageFilter(root: string, needed: ReadonlySet<string>, deps: InstallDeps): (from: string) => Promise<boolean> {
  return async (from) => {
    if (isOtherPlatform(from, deps) || isUnneededPackage(from, needed)) return false;
    if (basename(from) === ".bin" && basename(dirname(from)) === "node_modules") return false;
    if (!(await lstat(from)).isSymbolicLink()) return true;
    const target = await readlink(from);
    return !isAbsolute(target) && resolve(dirname(from), target).startsWith(root + sep);
  };
}

export async function writeLauncher(dir: string, { name, content }: Launcher): Promise<void> {
  const path = join(dir, "bin", name);
  await mkdir(join(dir, "bin"), { recursive: true });
  await writeFileAtomic(path, content, 0o755);
  await chmod(path, 0o755); // the umask applies to a new file's mode
}

function whyNotStarted({ code, stdout, stderr }: ExecResult, version: string): string {
  if (code === 0) return `it reported Node ${stdout.trim()}, not ${version}`;
  const said = stderr.trim().split("\n")[0];
  if (said) return said;
  return code === null ? "it did not finish" : `it exited with code ${code}`;
}

/** Copies Node beside the launcher and starts it once: a build that cannot run alone must not be published. */
async function copyNode(dir: string, { from, version }: NonNullable<InstallVersionOptions["node"]>, deps: InstallDeps): Promise<void> {
  const path = nodeIn(dir, deps.platform);
  await mkdir(dirname(path), { recursive: true });
  await copyFile(from, path, constants.COPYFILE_FICLONE);
  await chmod(path, 0o755);
  const result = await deps.exec(path, ["-p", "process.versions.node"], { timeoutMs: NODE_CHECK_TIMEOUT_MS });
  if (result.code === 0 && result.stdout.trim() === version) return;
  throw new Error(
    `Facta's copy of Node did not start: ${whyNotStarted(result, version)}. Run init again with --system-node to use your own Node.`,
  );
}

async function fillVersion(dir: string, options: InstallVersionOptions, deps: InstallDeps): Promise<void> {
  const { source, install, launcher, node } = options;
  const needed = new Set(source.packages.map((dir) => join(source.baseDir, dir)));
  for (const relative of source.directories) {
    const from = join(source.baseDir, relative);
    await deps.copy(from, join(dir, relative), {
      recursive: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE, // a clone on APFS and btrfs, a plain copy elsewhere
      filter: packageFilter(from, needed, deps),
    });
  }
  if (node !== null) await copyNode(dir, node, deps);
  const info: InstallJson = { version: source.version, ...install, sourceKind: source.sourceKind };
  await writeFile(join(dir, INSTALL_JSON_FILE), `${JSON.stringify(info, null, 2)}\n`);
  await writeLauncher(dir, launcher);
  await writeFile(join(dir, COMPLETE_FILE), "");
}

async function publish(temp: string, final: string, deps: InstallDeps): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await deps.rename(temp, final);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (deps.platform !== "win32" || !BUSY_CODES.has(code) || attempt === RENAME_ATTEMPTS) throw error;
      await deps.sleep(RENAME_WAIT_MS * attempt);
    }
  }
}

/** Installs the source as `versions/<v>`; a complete version already there is left as it is. */
export async function installVersion(options: InstallVersionOptions, overrides: Partial<InstallDeps> = {}): Promise<void> {
  const deps = { ...REAL_DEPS, ...overrides };
  const final = options.layout.versionDir(options.source.version);
  if (await isComplete(final)) return;
  await mkdir(options.layout.versionsDir, { recursive: true, mode: 0o700 });
  const temp = `${final}.tmp-${randomBytes(6).toString("hex")}`;
  try {
    await mkdir(temp);
    await fillVersion(temp, options, deps);
    // Another init may have published it while this one was copying: that one must not be removed.
    if (await isComplete(final)) return;
    await rm(final, { recursive: true, force: true });
    await publish(temp, final, deps);
  } catch (error) {
    // Another init may have published the same version while this one was copying.
    if (!(await isComplete(final))) throw error;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
