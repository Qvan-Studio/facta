import { spawn } from "node:child_process";
import { PACKAGE_NAME } from "../home/npx-command.ts";
import { findExecutable } from "./agents/find-executable.ts";
import { spawnPlan, type Exec } from "./exec.ts";
import { isVersion } from "./install/compare-versions.ts";

/*
 * npm and npx, for `facta upgrade` run from the installed copy. Both are started from the Facta
 * home, never from the user's project: a project can hold its own npm.cmd, node.exe or .npmrc.
 */

const VIEW_TIMEOUT_MS = 60_000;

export interface NpmEnvironment {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  /** The Facta home: the working directory. */
  readonly home: string;
}

export interface NpmCommand {
  readonly program: string;
  readonly args: string[];
  readonly options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv };
}

/** A relative FACTA_HOME would name another directory from the new working directory. */
function childEnv({ platform, env, home }: NpmEnvironment): NodeJS.ProcessEnv {
  const moved = env.FACTA_HOME ? { ...env, FACTA_HOME: home } : env;
  return platform === "win32" ? { ...moved, NoDefaultCurrentDirectoryInExePath: "1" } : moved;
}

/** On Windows by its full path: cmd.exe looks in the current directory before PATH. */
export async function npmCommand(where: NpmEnvironment, name: "npm" | "npx", args: readonly string[]): Promise<NpmCommand> {
  const { platform, env, home } = where;
  const program = platform === "win32" ? await findExecutable(name, env, platform) : name;
  if (program === null) throw new Error(`${name} was not found on PATH`);
  return { program, args: [...args], options: { cwd: home, env: childEnv(where) } };
}

/** The version the registry holds. Throws with a message for the user. */
export async function latestVersion(exec: Exec, where: NpmEnvironment): Promise<string> {
  const { program, args, options } = await npmCommand(where, "npm", ["view", PACKAGE_NAME, "version"]);
  const { code, stdout, stderr } = await exec(program, args, { ...options, timeoutMs: VIEW_TIMEOUT_MS });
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
export function inherit(program: string, args: readonly string[], context: NpmCommand["options"]): Promise<number> {
  return new Promise((resolve, reject) => {
    const plan = spawnPlan(process.platform, program, args, context);
    if (typeof plan === "string") return reject(new Error(plan));
    const child = spawn(plan.program, plan.args, { ...plan.options, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
}
