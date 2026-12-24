import { spawn } from "node:child_process";
import type { Exec } from "./exec.ts";
import { isVersion } from "./install/compare-versions.ts";

/*
 * npm and npx, for `facta upgrade` run from the installed copy. Every argument is a constant of
 * Facta's own: nothing here quotes for cmd.exe.
 */

export const PACKAGE_NAME = "@qvan-studio/facta";
const VIEW_TIMEOUT_MS = 60_000;

export function npmCommand(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  program: "npm" | "npx",
  args: readonly string[],
): { program: string; args: string[] } {
  if (platform !== "win32") return { program, args: [...args] };
  return { program: env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", [program, ...args].join(" ")] };
}

/** The version the registry holds. Throws with a message for the user. */
export async function latestVersion(exec: Exec, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Promise<string> {
  const command = npmCommand(platform, env, "npm", ["view", PACKAGE_NAME, "version"]);
  const { code, stdout, stderr } = await exec(command.program, command.args, { timeoutMs: VIEW_TIMEOUT_MS });
  if (code !== 0) {
    if (/\bE404\b/.test(stderr)) {
      throw new Error(`${PACKAGE_NAME} is not published to the npm registry yet, so there is nothing to upgrade to`);
    }
    const said = stderr.trim().split("\n")[0]?.replace(/^npm error /, "") || `exit code ${code}`;
    throw new Error(`Could not ask the npm registry: ${said}`);
  }
  const version = stdout.trim();
  if (!isVersion(version)) throw new Error(`The npm registry answered with no version of ${PACKAGE_NAME}`);
  return version;
}

/** Runs a program on this terminal and resolves with its exit code. */
export function inherit(program: string, args: readonly string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, [...args], { stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
}
