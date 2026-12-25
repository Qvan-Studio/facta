/*
 * Snapshot files: `<dataDir>/snapshots/<group as hex>/<snapshotId>.blob`. Temp files and group
 * directory names are those of blob-files.ts.
 */
import { rmSync } from "node:fs";
import { open, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { UUID_V7_RE } from "@qvan-studio/facta-protocol";
import { ensurePrivateDir, GROUP_DIR, groupDirName, groupOfDirName, publishFile } from "./blob-files.ts";

export interface SnapshotName {
  readonly group: string;
  readonly id: string;
}

const SUFFIX = ".blob";

export interface SnapshotFiles {
  /** Takes a file from `BlobFiles.writeTemp`. */
  publish(temp: string, name: SnapshotName): void;
  open(name: SnapshotName): Promise<FileHandle>;
  /** Synchronous, so no upload of the same id can run between a commit and the unlink. */
  remove(name: SnapshotName): void;
  list(): Promise<SnapshotName[]>;
}

/** Only names this module writes: the sweep must not remove a file somebody else put there. */
async function listSnapshotFiles(root: string): Promise<SnapshotName[]> {
  const names: SnapshotName[] = [];
  for (const dir of await readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || !GROUP_DIR.test(dir.name)) continue;
    const group = groupOfDirName(dir.name);
    for (const file of await readdir(join(root, dir.name))) {
      const id = file.slice(0, -SUFFIX.length);
      if (file.endsWith(SUFFIX) && UUID_V7_RE.test(id)) names.push({ group, id });
    }
  }
  return names;
}

export async function openSnapshotFiles(dataDir: string): Promise<SnapshotFiles> {
  const root = join(dataDir, "snapshots");
  await ensurePrivateDir(root);
  const pathOf = ({ group, id }: SnapshotName): string => {
    if (!UUID_V7_RE.test(id)) throw new Error("snapshot path: invalid id");
    return join(root, groupDirName(group), `${id}${SUFFIX}`);
  };
  return {
    publish: (temp, name) => publishFile(root, temp, pathOf(name)),
    open: (name) => open(pathOf(name), "r"),
    remove: (name) => rmSync(pathOf(name), { force: true }),
    list: () => listSnapshotFiles(root),
  };
}
