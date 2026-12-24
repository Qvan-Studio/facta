import { spawn as nodeSpawn } from "node:child_process";
import { win32 } from "node:path";

/*
 * Opening a URL with the platform's opener. No shell: `cmd /c start` would read the `#` and
 * quoting its own way.
 */

interface OpenerProcess {
  once(event: "spawn" | "error", listener: () => void): unknown;
  unref(): void;
}

export type Spawn = (command: string, args: readonly string[], options: { stdio: "ignore"; detached: boolean }) => OpenerProcess;

export interface OpenDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawn?: Spawn;
}

function opener(url: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): [string, string[]] {
  if (platform === "darwin") return ["open", [url]];
  if (platform !== "win32") return ["xdg-open", [url]];
  // By full path: Windows looks for a bare name in the current directory first.
  const rundll = win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe");
  return [rundll, ["url.dll,FileProtocolHandler", url]];
}

/** True once the opener has started; false when it could not. */
export function openUrl(url: string, deps: OpenDeps = {}): Promise<boolean> {
  const { platform = process.platform, env = process.env, spawn = nodeSpawn as Spawn } = deps;
  const [command, args] = opener(url, platform, env);
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { stdio: "ignore", detached: platform !== "win32" });
      child.once("error", () => resolve(false));
      child.once("spawn", () => resolve(true));
      child.unref();
    } catch {
      resolve(false);
    }
  });
}
