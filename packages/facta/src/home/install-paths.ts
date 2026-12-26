import { existsSync } from "node:fs";
import { join } from "node:path";

/*
 * Where an installed copy lives (docs/design.md#daemon). Under home/ because the MCP shim needs it
 * as well as `facta init`, and mcp/** may not import cli/**.
 */

export const COMPLETE_FILE = ".complete";
export const INSTALL_JSON_FILE = "install.json";

/** The Facta package inside a version directory (or `current`). */
export const packageIn = (dir: string): string => join(dir, "node_modules", "@qvan-studio", "facta");

/** The entry script of that package. */
export const entryIn = (dir: string): string => join(packageIn(dir), "bin", "facta.js");

export const currentDir = (home: string): string => join(home, "current");

/** Facta's own copy of Node inside a version directory (or `current`). */
export const nodeIn = (dir: string, platform: NodeJS.Platform = process.platform): string =>
  join(dir, "bin", platform === "win32" ? "node.exe" : "node");

/** The entry of the installed copy, or null when `current` holds no complete version. */
export function installedEntry(home: string): string | null {
  const current = currentDir(home);
  return existsSync(join(current, COMPLETE_FILE)) ? entryIn(current) : null;
}

/** Facta's own Node, reached through `current`, or null when the installed version has none. */
export function installedNode(home: string, platform: NodeJS.Platform = process.platform): string | null {
  const current = currentDir(home);
  const node = nodeIn(current, platform);
  return existsSync(join(current, COMPLETE_FILE)) && existsSync(node) ? node : null;
}
