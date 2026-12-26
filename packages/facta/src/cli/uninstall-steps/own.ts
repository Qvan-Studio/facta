import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { InitContext } from "../init-steps/contract.ts";
import { isOwnEntry } from "../agents/own-entry.ts";
import { installLayout } from "../install/layout.ts";

/** Where `path` leads through every link; itself when it cannot be resolved. */
function leadsTo(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/**
 * Whether a script that an agent runs is this home's install, by its spelling or by where it leads:
 * one home can be named two ways (a link; `/var` and `/private/var`), and what is taken for another
 * home's hook is left while `programs` deletes what it runs.
 */
export function ownsScript({ paths, platform }: InitContext): (script: string) => boolean {
  const layout = installLayout(paths.home);
  return (script) => {
    if (isOwnEntry(script, layout, platform)) return true;
    // A relative script would be resolved against the folder `uninstall` happens to run in.
    if (!isAbsolute(script)) return false;
    const real = { entry: leadsTo(layout.entry), versionsDir: leadsTo(layout.versionsDir) };
    return isOwnEntry(leadsTo(script), real, platform);
  };
}
