import { randomBytes } from "node:crypto";
import { readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { isVersion } from "./compare-versions.ts";
import type { InstallLayout } from "./layout.ts";

/* Removes old versions and the leftovers of killed installs. */

export interface PruneDeps {
  readonly rename: typeof rename;
  readonly rm: typeof rm;
}

export interface PruneResult {
  readonly removed: string[];
  readonly skipped: string[];
}

export const TEMP_MARK = ".tmp-";
/** A younger temporary directory may belong to an init that is still running. */
const TEMP_MAX_AGE_MS = 60 * 60 * 1000;

type Outcome = "removed" | "skipped" | "kept";

/**
 * A version is renamed first, so one that is in use (Windows) stays whole and one that is only
 * partly deleted no longer carries a version name.
 */
async function pruneVersion(path: string, deps: PruneDeps): Promise<Outcome> {
  const temp = `${path}${TEMP_MARK}${randomBytes(6).toString("hex")}`;
  try {
    await deps.rename(path, temp);
    await deps.rm(temp, { recursive: true, force: true });
    return "removed";
  } catch {
    return "skipped";
  }
}

async function pruneTemp(path: string, deps: PruneDeps): Promise<Outcome> {
  try {
    if (Date.now() - (await stat(path)).mtimeMs < TEMP_MAX_AGE_MS) return "kept";
    await deps.rm(path, { recursive: true, force: true });
    return "removed";
  } catch {
    return "skipped";
  }
}

async function listDirectories(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function pruneVersions(
  layout: InstallLayout,
  keep: readonly string[],
  overrides: Partial<PruneDeps> = {},
): Promise<PruneResult> {
  const deps = { rename, rm, ...overrides };
  const result: PruneResult = { removed: [], skipped: [] };
  for (const name of await listDirectories(layout.versionsDir)) {
    const path = join(layout.versionsDir, name);
    let outcome: Outcome = "kept";
    if (name.includes(TEMP_MARK)) outcome = await pruneTemp(path, deps);
    else if (isVersion(name) && !keep.includes(name)) outcome = await pruneVersion(path, deps);
    if (outcome !== "kept") result[outcome].push(name);
  }
  return result;
}
