import { posix, win32 } from "node:path";
import { launcherName } from "./install/launchers.ts";
import { installLayout } from "./install/layout.ts";
import { shellCommand, type ShellCommand } from "./shell-word.ts";

/*
 * What `facta init` ends with. `commands/init.ts` loads before the platform check, so nothing here
 * may import what loads a native module.
 */

export interface NextStepsOptions {
  /** The Facta home. */
  readonly home: string;
  readonly platform: NodeJS.Platform;
  /** The claude-code or codex step changed something. */
  readonly agentsChanged: boolean;
}

/** The second line's command starts under the first one's. */
function checkLines(command: ShellCommand): string[] {
  if (typeof command === "string") return [`To check on it: ${command} status`];
  return [`To check on it, in PowerShell: ${command.powershell} status`, `                   in cmd.exe: ${command.cmd} status`];
}

/** Starts with an empty line. The command goes through `current`, so it outlives an upgrade. */
export function nextSteps({ home, platform, agentsChanged }: NextStepsOptions): string {
  // Joined for the platform of the command, not of this machine: the tests print both anywhere.
  const { join } = platform === "win32" ? win32 : posix;
  const launcher = join(installLayout(home).current, "bin", launcherName(platform));
  return [
    "",
    ...(agentsChanged ? ["Facta is set up. Restart any open agent sessions so they load it."] : []),
    ...checkLines(shellCommand(launcher, platform)),
  ].join("\n");
}
