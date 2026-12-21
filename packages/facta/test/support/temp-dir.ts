import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";

/**
 * Temp directories under os.tmpdir(), removed after each test even when it fails. Call inside
 * `describe` (or at file top level); returns a function that makes a fresh directory.
 */
export function useTempDirs(): () => Promise<string> {
  const made: string[] = [];
  afterEach(async () => {
    await Promise.all(made.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });
  return async () => {
    const dir = await mkdtemp(join(tmpdir(), "facta-sqlite-"));
    made.push(dir);
    return dir;
  };
}
