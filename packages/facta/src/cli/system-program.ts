import { win32 } from "node:path";

/*
 * Windows searches the current directory before PATH for a program named without a path, so one of
 * the system's own is started by its full path: the directory may be a cloned repository.
 */

export const systemProgram = (name: string, env: NodeJS.ProcessEnv): string =>
  win32.join(env.SystemRoot ?? "C:\\Windows", "System32", name);
