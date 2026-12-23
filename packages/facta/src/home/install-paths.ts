import { existsSync } from "node:fs";
import { join } from "node:path";

/*
 * Where an installed copy lives (docs/design.md#daemon). Under home/ because the MCP shim needs it
 * as well as `facta init`, and mcp/** may not import cli/**.
 */

export const COMPLETE_FILE = ".complete";
export const INSTALL_JSON_FILE = "install.json";

/** The entry script of the Facta package inside a version directory (or `current`). */
export const entryIn = (dir: string): string => join(dir, "node_modules", "@qvan-studio", "facta", "bin", "facta.js");

export const currentDir = (home: string): string => join(home, "current");

/** The entry of the installed copy, or null when `current` holds no complete version. */
export function installedEntry(home: string): string | null {
  const current = currentDir(home);
  return existsSync(join(current, COMPLETE_FILE)) ? entryIn(current) : null;
}
