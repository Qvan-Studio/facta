import { posix } from "node:path";
import type { InstallLayout } from "../install/layout.ts";

/* Whose entry an agent setting runs: `uninstall` removes only what runs this home's install. */

export function isOwnEntry(
  path: string,
  layout: Pick<InstallLayout, "entry" | "versionsDir">,
  platform: NodeJS.Platform,
): boolean {
  // `..` is resolved first, or a path could leave `versions/` again after entering it.
  const spelled = (value: string): string => {
    const normal = posix.normalize(value.replaceAll("\\", "/"));
    return platform === "win32" ? normal.toLowerCase() : normal;
  };
  if (path === "") return false;
  const script = spelled(path);
  return script === spelled(layout.entry) || script.startsWith(`${spelled(layout.versionsDir)}/`);
}
