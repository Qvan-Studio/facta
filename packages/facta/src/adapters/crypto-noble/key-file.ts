import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import { KeyFileError } from "./errors.ts";
import { parseKeyDocument, type KeyDocument, type KeyState } from "./key-schema.ts";

/*
 * The only adapter file that touches the file system. Everything is synchronous: the port's reads
 * are, and writes are rare. The lock and write protocol is #20's (home/identity.ts and
 * home/secure-fs.ts, which an adapter may not import), so both writers share keys/device.lock.
 *
 * Windows: mode checks are skipped. `stat.mode` carries no permissions there and the file lives in
 * the user's profile directory; OS keychain and DACL protection are out of scope for v1.
 */

const isWindows = process.platform === "win32";
const GROUP_OTHER_BITS = 0o077;
const LOCK_STALE_MS = 30_000;
const LOCK_POLL_MS = 20;
const LOCK_WAIT_MS = 15_000;
const TEMP_PREFIX = "device.json.tmp-";

export interface LoadedKeys {
  readonly doc: KeyDocument;
  readonly state: KeyState;
  /** Changes when the file does. */
  readonly stamp: string;
}

const pathsIn = (factaHome: string): { dir: string; file: string; lock: string } => {
  const dir = join(factaHome, "keys");
  return { dir, file: join(dir, "device.json"), lock: join(dir, "device.lock") };
};
const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
const stampFrom = (info: Stats): string => `${info.mtimeMs}:${info.size}`;

function statFile(file: string): Stats {
  try {
    return lstatSync(file);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    throw new KeyFileError("missing", `${file} does not exist; run facta init`);
  }
}

export const keyFileStamp = (factaHome: string): string => stampFrom(statFile(pathsIn(factaHome).file));

function assertPrivate(file: string, info: Stats): void {
  if (!info.isFile()) throw new KeyFileError("corrupt", `${file} is not a regular file`);
  if (isWindows) return;
  if (process.getuid !== undefined && info.uid !== process.getuid()) {
    throw new KeyFileError("insecure-permissions", `${file} is owned by another user`);
  }
  if ((info.mode & GROUP_OTHER_BITS) !== 0) {
    throw new KeyFileError("insecure-permissions", `${file} is readable or writable by others; run chmod 600 ${file}`);
  }
}

/** Reads and checks the file. Writes nothing. */
export function readKeyFile(factaHome: string): LoadedKeys {
  const { file } = pathsIn(factaHome);
  const info = statFile(file); // before reading, so a change in between is seen at the next check
  assertPrivate(file, info);
  let parsed: ReturnType<typeof parseKeyDocument>;
  try {
    parsed = parseKeyDocument(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error; // the parser's message would quote the file
    parsed = undefined;
  }
  if (parsed === undefined) throw new KeyFileError("corrupt", `${file} is corrupt`);
  return { ...parsed, stamp: stampFrom(info) };
}

const sleep = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** `wx` creates it or fails; a lock older than 30 s was left by a crash. */
function acquireLock(lock: string): void {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      return;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    try {
      if (Date.now() - lstatSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true });
    } catch {
      // The holder released it between our open and stat; try again.
    }
    if (Date.now() > deadline) throw new Error("Timed out waiting for keys/device.lock");
    sleep(LOCK_POLL_MS);
  }
}

function makeDirPrivate(dir: string): void {
  if (isWindows) return;
  const info = lstatSync(dir);
  if (!info.isDirectory()) throw new KeyFileError("insecure-permissions", `${dir} is not a directory`);
  if ((info.mode & GROUP_OTHER_BITS) !== 0) chmodSync(dir, 0o700);
}

function fsyncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Temp file (`wx`, 0600), fsync, rename over the key file, fsync the directory. Under the lock. */
function replaceFile(dir: string, file: string, text: string): void {
  for (const name of readdirSync(dir)) {
    if (name.startsWith(TEMP_PREFIX)) rmSync(join(dir, name), { force: true }); // left by a crash
  }
  const temp = join(dir, `${TEMP_PREFIX}${randomBytes(6).toString("hex")}`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  if (!isWindows) fsyncPath(dir); // directories cannot be opened for fsync on Windows
}

/**
 * Read, change and write under the lock. `change` sees the file as it is now and returns the new
 * content, or null to write nothing. A result that would not load again is never written.
 */
export function updateKeyFile(factaHome: string, change: (current: LoadedKeys) => KeyDocument | null): LoadedKeys {
  const { dir, file, lock } = pathsIn(factaHome);
  statFile(file); // a missing file is `missing`, and no directory or lock is created
  makeDirPrivate(dir);
  acquireLock(lock);
  try {
    const current = readKeyFile(factaHome);
    const next = change(current);
    if (next === null) return current;
    const text = `${JSON.stringify(next, null, 2)}\n`;
    if (parseKeyDocument(JSON.parse(text)) === undefined) throw new Error("refusing to write an invalid key file");
    replaceFile(dir, file, text);
    return readKeyFile(factaHome);
  } finally {
    rmSync(lock, { force: true });
  }
}
