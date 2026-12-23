import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Writes each file under `root`, creating directories. A non-string content is written as JSON. */
export async function writeTree(root: string, files: Record<string, unknown>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
  }
}

/** The files of a package installed at `dir`: a package.json and one module. */
export function pkg(dir: string, manifest: Record<string, unknown> = {}): Record<string, unknown> {
  const name = dir.slice(dir.lastIndexOf("node_modules/") + "node_modules/".length);
  return { [`${dir}/package.json`]: { name, version: "1.0.0", ...manifest }, [`${dir}/index.js`]: `// ${dir}` };
}

export const FACTA_DIR = "node_modules/@qvan-studio/facta";
export const ENTRY = `${FACTA_DIR}/bin/facta.js`;

/** The Facta package itself, with its entry script. */
export function factaPkg(manifest: Record<string, unknown> = {}, dir = FACTA_DIR): Record<string, unknown> {
  return { ...pkg(dir, { version: "0.1.0", ...manifest }), [`${dir}/bin/facta.js`]: "// entry" };
}
