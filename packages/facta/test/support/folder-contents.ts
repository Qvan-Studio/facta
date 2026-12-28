import { readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";

/** Every file and link under `dir`, with what it holds or leads to. */
export async function folderContents(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const lines = await Promise.all(
    entries.map(async (entry) => {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) return [`${path} -> ${await readlink(path)}`];
      if (entry.isDirectory()) return [`${path}/`, ...(await folderContents(path))];
      return [`${path}: ${await readFile(path, "utf8")}`];
    }),
  );
  return lines.flat().sort();
}
