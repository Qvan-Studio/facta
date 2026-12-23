import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

/* Looking a program up on PATH, to run it by its full path. */

/** What `exec` can start: the last two go through cmd.exe. */
const WINDOWS_RUNNABLE = [".com", ".exe", ".bat", ".cmd"];
const WINDOWS_DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";

/** Windows names its variables in any case (`Path`), and a copied environment keeps that case. */
function lookup(env: NodeJS.ProcessEnv, name: string, windows: boolean): string | undefined {
  if (!windows) return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

function fileNames(name: string, env: NodeJS.ProcessEnv, windows: boolean): string[] {
  if (!windows) return [name];
  const extensions = (lookup(env, "PATHEXT", windows) ?? WINDOWS_DEFAULT_PATHEXT).toLowerCase().split(";");
  return extensions.filter((extension) => WINDOWS_RUNNABLE.includes(extension)).map((extension) => `${name}${extension}`);
}

async function isExecutableFile(path: string, windows: boolean): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    if (!windows) await access(path, constants.X_OK);
    return true;
  } catch {
    return false; // missing or unreadable: not a program we can run
  }
}

export async function findExecutable(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<string | null> {
  const windows = platform === "win32";
  const names = fileNames(name, env, windows);
  const entries = (lookup(env, "PATH", windows) ?? "").split(windows ? ";" : ":");
  for (const entry of entries) {
    const dir = windows ? entry.replaceAll('"', "") : entry;
    // A relative entry would run whatever the current directory holds.
    if (!isAbsolute(dir)) continue;
    for (const file of names) {
      if (await isExecutableFile(join(dir, file), windows)) return join(dir, file);
    }
  }
  return null;
}
