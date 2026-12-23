import { join } from "node:path";
import { currentDir, entryIn } from "../../home/install-paths.ts";

/* The paths of installed versions under the Facta home (docs/design.md#daemon). */

export interface InstallLayout {
  readonly versionsDir: string;
  /** Link to the version in use. */
  readonly current: string;
  /** The entry script reached through `current`: what agent tools and services run. */
  readonly entry: string;
  versionDir(version: string): string;
}

export function installLayout(home: string): InstallLayout {
  const versionsDir = join(home, "versions");
  const current = currentDir(home);
  return { versionsDir, current, entry: entryIn(current), versionDir: (version) => join(versionsDir, version) };
}
