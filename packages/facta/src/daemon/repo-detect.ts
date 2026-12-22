import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { normalizeRemoteUrl } from "../core/repo-scope.ts";

/*
 * Finds the repository scope for a directory by reading git files. It never runs `git`: git in an
 * arbitrary cloned repository can execute repository-controlled configuration (core.fsmonitor),
 * and a process spawn costs time on every prompt. `include` and `includeIf` are not followed.
 */

export interface RepoInfo {
  readonly scope: string;
  readonly root: string;
}

const CACHE_TTL_MS = 30_000;
const CACHE_MAX_ENTRIES = 256;
const MAX_WALK_DEPTH = 64;
const MAX_CONFIG_BYTES = 1_048_576;
const REMOTE_SECTION = /^\[remote\s+"([^"]*)"\]$/;

async function exists(path: string): Promise<"dir" | "file" | null> {
  try {
    const info = await stat(path);
    return info.isDirectory() ? "dir" : "file";
  } catch {
    return null;
  }
}

// O_NONBLOCK keeps a FIFO from blocking the open; Windows has no such flag and no FIFOs.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

/** A regular file of at most MAX_CONFIG_BYTES, checked on the open handle before reading. */
async function readSmall(path: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, OPEN_FLAGS);
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES) return null;
    return await handle.readFile("utf8");
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

/** The git dir for a `.git` entry: itself when a directory, else the target of `gitdir: <path>`. */
async function gitDirOf(dotGit: string, kind: "dir" | "file"): Promise<string | null> {
  if (kind === "dir") return dotGit;
  const text = await readSmall(dotGit);
  const match = text === null ? null : /^gitdir:\s*(.+?)\s*$/m.exec(text);
  const target = match?.[1];
  return target === undefined ? null : resolve(dirname(dotGit), target);
}

/** The config file of a git dir; a worktree's `commondir` points at the shared directory. */
async function configPathOf(gitDir: string): Promise<string> {
  const common = (await readSmall(join(gitDir, "commondir")))?.trim();
  if (common === undefined || common === "") return join(gitDir, "config");
  return join(isAbsolute(common) ? common : resolve(gitDir, common), "config");
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"')) {
    const end = trimmed.indexOf('"', 1);
    return end === -1 ? trimmed.slice(1) : trimmed.slice(1, end);
  }
  const comment = trimmed.search(/[#;]/);
  return (comment === -1 ? trimmed : trimmed.slice(0, comment)).trim();
}

/** The `url` of the origin remote, else of the first remote in file order. INI subset only. */
export function parseRemoteUrl(config: string): string | null {
  const urls = new Map<string, string>();
  let section: string | null = null;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      section = REMOTE_SECTION.exec(line)?.[1] ?? null;
      continue;
    }
    const eq = line.indexOf("=");
    if (section === null || eq === -1 || line.slice(0, eq).trim().toLowerCase() !== "url") continue;
    if (!urls.has(section)) urls.set(section, unquote(line.slice(eq + 1)));
  }
  return urls.get("origin") ?? urls.values().next().value ?? null;
}

async function detect(cwd: string): Promise<RepoInfo | null> {
  let dir = resolve(cwd);
  for (let depth = 0; depth < MAX_WALK_DEPTH; depth++) {
    const dotGit = join(dir, ".git");
    const kind = await exists(dotGit);
    if (kind !== null) {
      const gitDir = await gitDirOf(dotGit, kind);
      const config = gitDir === null ? null : await readSmall(await configPathOf(gitDir));
      const url = config === null ? null : parseRemoteUrl(config);
      const scope = url === null ? null : normalizeRemoteUrl(url);
      return scope === null ? null : { scope, root: dir };
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

export interface RepoResolverOptions {
  readonly now?: () => number;
  readonly maxEntries?: number;
  readonly ttlMs?: number;
}

/** A resolver with its own cache: per cwd, 30 s, at most 256 entries (the oldest goes first). */
export function createRepoResolver(opts: RepoResolverOptions = {}): (cwd: string) => Promise<RepoInfo | null> {
  const now = opts.now ?? Date.now;
  const maxEntries = opts.maxEntries ?? CACHE_MAX_ENTRIES;
  const ttlMs = opts.ttlMs ?? CACHE_TTL_MS;
  const cache = new Map<string, { readonly at: number; readonly info: RepoInfo | null }>();
  return async (cwd) => {
    if (!isAbsolute(cwd)) return null;
    const hit = cache.get(cwd);
    if (hit !== undefined && now() - hit.at < ttlMs) return hit.info;
    const info = await detect(cwd);
    cache.delete(cwd);
    cache.set(cwd, { at: now(), info });
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return info;
  };
}

export const resolveRepo: (cwd: string) => Promise<RepoInfo | null> = createRepoResolver();
