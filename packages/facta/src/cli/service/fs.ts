import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileAtomic } from "../../home/secure-fs.ts";
import { decodeText } from "./escape.ts";
import type { ServiceFs } from "./types.ts";

/** Readable by all, as the service managers' own files are. */
const DEFINITION_MODE = 0o644;

export const serviceFs: ServiceFs = {
  async read(path) {
    try {
      return decodeText(await readFile(path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
  async write(path, content) {
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomic(path, content, DEFINITION_MODE);
  },
  async mkdir(path) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  },
  async remove(path) {
    await rm(path, { force: true });
  },
};
