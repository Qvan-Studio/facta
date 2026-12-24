import { join } from "node:path";
import { launcherName } from "./install/launchers.ts";
import { installLayout } from "./install/layout.ts";
import { shellWord } from "./shell-word.ts";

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

/** Starts with an empty line. The command goes through `current`, so it outlives an upgrade. */
export function nextSteps({ home, platform, agentsChanged }: NextStepsOptions): string {
  const launcher = join(installLayout(home).current, "bin", launcherName(platform));
  return [
    "",
    ...(agentsChanged ? ["Facta is set up. Restart any open agent sessions so they load it."] : []),
    `To check on it: ${shellWord(launcher, platform)} status`,
  ].join("\n");
}
