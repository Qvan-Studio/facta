import { randomBytes } from "node:crypto";
import { readlink, realpath, rename, rmdir, symlink, unlink } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { isComplete } from "./copy-version.ts";
import type { InstallLayout } from "./layout.ts";

/*
 * `<home>/current`: a symlink on POSIX, a directory junction on Windows (no administrator rights or
 * Developer Mode needed).
 */

export interface CurrentLinkDeps {
  readonly platform: NodeJS.Platform;
  readonly symlink: typeof symlink;
  readonly rename: typeof rename;
  readonly rmdir: typeof rmdir;
  readonly unlink: typeof unlink;
  readonly sleep: (ms: number) => Promise<void>;
}

const REAL_DEPS: CurrentLinkDeps = {
  platform: process.platform,
  symlink,
  rename,
  rmdir,
  unlink,
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
};

const BUSY_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_ATTEMPTS = 6;
const RENAME_WAIT_MS = 100;

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "";

/** False when either path does not exist. */
async function isSameDirectory(a: string, b: string): Promise<boolean> {
  try {
    const [realA, realB] = await Promise.all([realpath(a), realpath(b)]);
    return realA === realB;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

/** The version `current` leads to, or null when it is no link into `versions/`. */
export async function readCurrent(layout: InstallLayout): Promise<string | null> {
  let target: string;
  try {
    target = resolve(dirname(layout.current), await readlink(layout.current));
  } catch (error) {
    if (["ENOENT", "EINVAL", "UNKNOWN"].includes(errorCode(error))) return null;
    throw error;
  }
  const version = basename(target);
  if (target === layout.versionDir(version)) return version;
  // The same home by another path. The parents are compared: the version may have been deleted.
  return (await isSameDirectory(dirname(target), layout.versionsDir)) ? version : null;
}

/** A junction cannot be renamed over another, so the old one goes first: not atomic, for milliseconds. */
async function replaceJunction(temp: string, current: string, deps: CurrentLinkDeps): Promise<void> {
  try {
    await deps.rmdir(current); // removes the link, not what it leads to
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  for (let attempt = 1; ; attempt++) {
    try {
      await deps.rename(temp, current);
      return;
    } catch (error) {
      if (!BUSY_CODES.has(errorCode(error)) || attempt === RENAME_ATTEMPTS) throw error;
      await deps.sleep(RENAME_WAIT_MS * attempt);
    }
  }
}

/** Points `current` at a complete version. */
export async function switchCurrent(
  layout: InstallLayout,
  version: string,
  overrides: Partial<CurrentLinkDeps> = {},
): Promise<void> {
  const deps = { ...REAL_DEPS, ...overrides };
  const target = layout.versionDir(version);
  if (!(await isComplete(target))) throw new Error(`Facta ${version} is not installed in ${target}`);
  const windows = deps.platform === "win32";
  const temp = `${layout.current}.tmp-${randomBytes(6).toString("hex")}`;
  // The type matters on Windows only, where a junction needs an absolute target.
  await deps.symlink(target, temp, "junction");
  try {
    if (windows) await replaceJunction(temp, layout.current, deps);
    else await deps.rename(temp, layout.current);
  } catch (error) {
    await (windows ? deps.rmdir(temp) : deps.unlink(temp)).catch(() => undefined);
    throw error;
  }
}
