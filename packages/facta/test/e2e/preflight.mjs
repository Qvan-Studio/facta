import { readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

/* What the install E2E checks before it changes anything. */

/** The longest Unix socket path macOS accepts. */
const MAX_SOCKET_PATH_BYTES = 103;

/** The canonical path, also of one that does not exist yet: its nearest existing parent is resolved. */
function real(path) {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return dirname(absolute) === absolute ? absolute : join(real(dirname(absolute)), basename(absolute));
  }
}

function entries(dir) {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/** A missing or empty directory, or one holding only `.facta/models` (the workflow restores it from a cache). */
export function assertUsableHome(home, realHome = homedir()) {
  const target = real(home);
  if (real(realHome) === target || real(realHome).startsWith(target.endsWith(sep) ? target : target + sep)) {
    throw new Error(`--home ${home} is the real home or contains it. Pass a new temporary directory.`);
  }
  const unexpected = [
    ...entries(target).filter((name) => name !== ".facta"),
    ...entries(join(target, ".facta")).filter((name) => name !== "models").map((name) => join(".facta", name)),
  ];
  if (unexpected.length > 0) {
    throw new Error(`--home ${home} is not empty (${unexpected.join(", ")}). Pass a new temporary directory.`);
  }
  if (process.platform !== "win32" && Buffer.byteLength(join(resolve(home), ".facta", "daemon.sock")) > MAX_SOCKET_PATH_BYTES) {
    throw new Error(`--home ${home} is too long for the daemon's Unix socket path. Pass a shorter one.`);
  }
}

/** The tarballs `bun pm pack` wrote for the package and the protocol package it depends on. */
export function findTarballs(dir) {
  const names = readdirSync(dir).filter((name) => name.endsWith(".tgz"));
  return [/^qvan-studio-facta-\d/, /^qvan-studio-facta-protocol-\d/].map((pattern) => {
    const found = names.filter((name) => pattern.test(name));
    if (found.length !== 1) {
      throw new Error(`Expected exactly one tarball matching ${pattern} in ${dir}, found ${found.length}`);
    }
    return resolve(dir, found[0]);
  });
}
