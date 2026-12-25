/*
 * Body files: `<dataDir>/blobs/<group as hex>/<opId>.<part>`, written through `<dataDir>/tmp/`.
 * Path components come only from values that passed the protocol's id regexes, so no request can
 * name a path outside. The group directory is hex, not the base64url id: ids that differ only in
 * case are different groups, and on a case-insensitive file system (macOS, Windows) they would
 * otherwise share a directory, letting one group overwrite another's files.
 */
import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rm, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { b64uDecode, b64uEncode, fromHex, toHex, UUID_V7_RE } from "@qvan-studio/facta-protocol";

export type BodyPart = "structure" | "content";
export interface BlobName {
  readonly group: string;
  readonly opId: string;
  readonly part: BodyPart;
}

const isWindows = process.platform === "win32";
const TEMP_NAME = /^blob-[0-9a-f]{32}\.tmp$/;
const GROUP_DIR = /^[0-9a-f]{32}$/;

export function blobPath(dataDir: string, group: string, opId: string, part: BodyPart): string {
  const bytes = b64uDecode(group);
  if (bytes === undefined || !UUID_V7_RE.test(opId)) throw new Error("blob path: invalid id");
  return join(dataDir, "blobs", toHex(bytes), `${opId}.${part}`);
}

/** Creates `dir` with mode 0700; refuses a symlink or another user's directory. */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (isWindows) return;
  const info = await lstat(dir);
  if (!info.isDirectory()) throw new Error(`${dir} is not a directory (a symbolic link is refused)`);
  if (info.uid !== process.getuid?.()) throw new Error(`${dir} is owned by another user`);
  if ((info.mode & 0o077) !== 0) await chmod(dir, 0o700);
}

function syncDirectory(dir: string): void {
  if (isWindows) return; // directories cannot be opened for fsync on Windows
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Only names this module writes: the sweep must not remove a file somebody else put there. */
async function listBlobs(blobs: string): Promise<BlobName[]> {
  const names: BlobName[] = [];
  for (const dir of await readdir(blobs, { withFileTypes: true })) {
    if (!dir.isDirectory() || !GROUP_DIR.test(dir.name)) continue;
    const group = b64uEncode(fromHex(dir.name));
    for (const file of await readdir(join(blobs, dir.name))) {
      const [opId = "", part, ...rest] = file.split(".");
      if (rest.length > 0 || !UUID_V7_RE.test(opId) || (part !== "structure" && part !== "content")) continue;
      names.push({ group, opId, part });
    }
  }
  return names;
}

export interface BlobFiles {
  /** Written and fsynced, not yet visible under its name. */
  writeTemp(bytes: Uint8Array): Promise<string>;
  /** Synchronous, so it can run between a transaction's check and its insert. */
  publish(temp: string, name: BlobName): void;
  discard(temp: string): Promise<void>;
  open(name: BlobName): Promise<FileHandle>;
  remove(name: BlobName): Promise<void>;
  list(): Promise<BlobName[]>;
  clearTemp(): Promise<void>;
}

export async function openBlobFiles(dataDir: string): Promise<BlobFiles> {
  const blobs = join(dataDir, "blobs");
  const tmp = join(dataDir, "tmp");
  await ensurePrivateDir(blobs);
  await ensurePrivateDir(tmp);
  const pathOf = ({ group, opId, part }: BlobName): string => blobPath(dataDir, group, opId, part);
  return {
    async writeTemp(bytes) {
      const temp = join(tmp, `blob-${randomBytes(16).toString("hex")}.tmp`);
      const handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(bytes).then(() => handle.sync()).finally(() => handle.close());
      } catch (error) {
        await rm(temp, { force: true }); // a full disk must not fill up further with every retry
        throw error;
      }
      return temp;
    },
    publish(temp, name) {
      const path = pathOf(name);
      const dir = dirname(path);
      if (mkdirSync(dir, { recursive: true, mode: 0o700 }) !== undefined) syncDirectory(blobs);
      renameSync(temp, path);
      syncDirectory(dir);
    },
    discard: (temp) => rm(temp, { force: true }),
    open: (name) => open(pathOf(name), "r"),
    remove: (name) => rm(pathOf(name), { force: true }),
    list: () => listBlobs(blobs),
    async clearTemp() {
      const ours = (await readdir(tmp)).filter((file) => TEMP_NAME.test(file));
      await Promise.all(ours.map((file) => rm(join(tmp, file), { force: true })));
    },
  };
}
