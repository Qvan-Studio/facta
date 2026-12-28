import { randomBytes } from "node:crypto";
import { readdir, rename, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { packageIn } from "../../home/install-paths.ts";
import { readInstallJson } from "../../home/installed-home.ts";
import { isVersion } from "./compare-versions.ts";
import type { InstallLayout } from "./layout.ts";

/*
 * Removes old versions and the leftovers of killed installs. `FACTA_HOME` can point anywhere, such
 * as at another program's `versions/`, so only what Facta made is removed.
 */

export interface PruneDeps {
  readonly rename: typeof rename;
  readonly rm: typeof rm;
}

export interface PruneResult {
  readonly removed: string[];
  readonly skipped: string[];
  /** Leftovers too young to remove: an install may still be writing them. */
  readonly recent: string[];
}

export const TEMP_MARK = ".tmp-";
/** A younger temporary directory may belong to an init that is still running. */
const TEMP_MAX_AGE_MS = 60 * 60 * 1000;

const LEFTOVER = new RegExp(`^(.+)${TEMP_MARK.replace(".", "\\.")}[0-9a-f]{12}$`);

/** True for the temporary name Facta gives a path: `<base>.tmp-<12 hex>`. */
export function isLeftoverOf(name: string, isBase: (base: string) => boolean): boolean {
  const base = LEFTOVER.exec(name)?.[1];
  return base !== undefined && isBase(base);
}

/**
 * An installed version is published by a rename, so it has both marks; either is enough, so that a
 * damaged install still goes.
 */
export async function isFactaVersion(dir: string): Promise<boolean> {
  if ((await readInstallJson(dir)) !== null) return true;
  return stat(packageIn(dir)).then(
    (info) => info.isDirectory(),
    () => false,
  );
}

type Outcome = "removed" | "skipped" | "recent" | "kept";

/** What happened, and under which name the folder is now. */
interface Pruned {
  readonly outcome: Outcome;
  readonly name: string;
}

/**
 * A version is renamed first, so one that is in use (Windows) stays whole and one that is only
 * partly deleted no longer carries a version name.
 */
async function pruneVersion(path: string, deps: PruneDeps): Promise<Pruned> {
  const temp = `${path}${TEMP_MARK}${randomBytes(6).toString("hex")}`;
  try {
    await deps.rename(path, temp);
  } catch {
    return { outcome: "skipped", name: basename(path) };
  }
  try {
    await deps.rm(temp, { recursive: true, force: true });
    return { outcome: "removed", name: basename(path) };
  } catch {
    return { outcome: "skipped", name: basename(temp) };
  }
}

async function pruneTemp(path: string, deps: PruneDeps): Promise<Outcome> {
  try {
    if (Date.now() - (await stat(path)).mtimeMs < TEMP_MAX_AGE_MS) return "recent";
    await deps.rm(path, { recursive: true, force: true });
    return "removed";
  } catch {
    return "skipped";
  }
}

/** The folders in `dir`; a link is not one. */
export async function listDirectories(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
}

export async function pruneVersions(
  layout: InstallLayout,
  keep: readonly string[],
  overrides: Partial<PruneDeps> = {},
): Promise<PruneResult> {
  const deps = { rename, rm, ...overrides };
  const result: PruneResult = { removed: [], skipped: [], recent: [] };
  for (const name of await listDirectories(layout.versionsDir)) {
    const path = join(layout.versionsDir, name);
    let pruned: Pruned = { outcome: "kept", name };
    if (isLeftoverOf(name, isVersion)) pruned = { outcome: await pruneTemp(path, deps), name };
    else if (isVersion(name) && !keep.includes(name) && (await isFactaVersion(path))) pruned = await pruneVersion(path, deps);
    if (pruned.outcome !== "kept") result[pruned.outcome].push(pruned.name);
  }
  return result;
}
