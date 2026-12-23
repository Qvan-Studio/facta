import { lstat } from "node:fs/promises";
import { ensurePrivateDir } from "../../home/secure-fs.ts";
import type { InitContext, InitStep, StepPlan } from "./contract.ts";

/* The Facta home, private to the user (0700 on POSIX). */

async function modeOf(path: string): Promise<number | null> {
  try {
    return (await lstat(path)).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function plan({ paths, platform }: InitContext): Promise<StepPlan> {
  const mode = await modeOf(paths.home);
  if (mode === null) return { state: "change", detail: `create ${paths.home}` };
  if (platform === "win32" || (mode & 0o077) === 0) return { state: "present", detail: paths.home };
  const note = `${paths.home} was open to other users (mode 0${mode.toString(8)}); it is now 0700.`;
  return { state: "change", detail: `make ${paths.home} private`, notes: [note] };
}

export const home: InitStep = { name: "home", plan, apply: ({ paths }) => ensurePrivateDir(paths.home) };
