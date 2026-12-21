import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/*
 * Private-by-default file helpers. POSIX mode and owner checks are skipped on Windows: there the
 * user profile directory's ACL applies and `stat.mode` carries no permission information.
 */

const isWindows = process.platform === "win32";
const GROUP_OTHER_BITS = 0o077;

function ownedByCurrentUser(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

/**
 * Creates `dir` (and parents) with mode 0700. An existing directory must be a real directory (not
 * a symlink) owned by the current user; any group or other bit is removed.
 */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (isWindows) return;
  const info = await lstat(dir);
  if (info.isSymbolicLink()) throw new Error(`${dir} is a symbolic link; refusing to use it`);
  if (!info.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (!ownedByCurrentUser(info.uid)) throw new Error(`${dir} is owned by another user; refusing to use it`);
  if ((info.mode & GROUP_OTHER_BITS) !== 0) await chmod(dir, 0o700);
}

async function fsyncDirectory(dir: string): Promise<void> {
  if (isWindows) return; // directories cannot be opened for fsync on Windows
  const handle = await open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Temp file (`wx`, mode 0600) in the same directory, fsync, rename over `path`, fsync the directory. */
export async function writeFileAtomic(path: string, data: string | Uint8Array, mode = 0o600): Promise<void> {
  const dir = dirname(path);
  const temp = join(dir, `${basename(path)}.tmp-${randomBytes(6).toString("hex")}`);
  const handle = await open(temp, "wx", mode);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  await fsyncDirectory(dir);
}

/** Throws unless `path` is a regular file owned by this user with no group or other permissions. */
export async function assertPrivateFile(path: string): Promise<void> {
  const info = await lstat(path);
  if (!info.isFile()) throw new Error(`${path} is not a regular file`);
  if (isWindows) return;
  if (!ownedByCurrentUser(info.uid)) throw new Error(`${path} is owned by another user`);
  if ((info.mode & GROUP_OTHER_BITS) !== 0) {
    throw new Error(`${path} has permissions wider than 0600; run chmod 600 on it`);
  }
}
