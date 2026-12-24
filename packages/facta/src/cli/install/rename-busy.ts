import type { rename } from "node:fs/promises";

/*
 * Virus scanners hold freshly written files open on Windows, which refuses to rename the directory
 * they are in. A whole version, with a Node binary in it, can take one several seconds.
 */

export interface RenameDeps {
  readonly platform: NodeJS.Platform;
  readonly rename: typeof rename;
  readonly sleep: (ms: number) => Promise<void>;
}

const BUSY_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);
const ATTEMPTS = 16;
/** Longer after each attempt: 12 seconds in all. */
const WAIT_MS = 100;

/** Renames, and on Windows waits for a path that is in use. */
export async function renameWhenFree(from: string, to: string, deps: RenameDeps): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await deps.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (deps.platform !== "win32" || !BUSY_CODES.has(code) || attempt === ATTEMPTS) throw error;
      await deps.sleep(WAIT_MS * attempt);
    }
  }
}
