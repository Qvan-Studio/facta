import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

/** Where `path` leads through every link; its own spelling when it cannot be resolved. */
export const realPathOf = (path: string): Promise<string> => realpath(path).catch(() => resolve(path));
