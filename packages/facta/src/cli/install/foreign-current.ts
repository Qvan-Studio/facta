import { lstat, readlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { readVersionLink } from "./current-link.ts";
import type { InstallLayout } from "./layout.ts";
import { isFactaVersion } from "./prune-versions.ts";

/*
 * `FACTA_HOME` can point at another program's folder, which may keep its own `current`. Only one
 * that Facta made may be replaced or removed.
 */

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "";

/** True when `link` leads into this home's `versions/`, to a version of Facta's or to nothing. */
export async function isFactaLink(link: string, layout: InstallLayout): Promise<boolean> {
  const version = await readVersionLink(link, layout);
  if (version === null) return false;
  const target = layout.versionDir(version);
  const gone = await lstat(target).then(
    () => false,
    (error: unknown) => errorCode(error) === "ENOENT",
  );
  return gone || (await isFactaVersion(target));
}

/** Why `current` cannot be replaced, or null when it is absent or Facta's. */
export async function foreignCurrentMessage(layout: InstallLayout): Promise<string | null> {
  const { current } = layout;
  const info = await lstat(current).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  });
  if (info === null) return null;
  const home = dirname(current);
  const advice = "Choose another folder with FACTA_HOME.";
  // Node reports a Windows junction as a symbolic link too.
  if (!info.isSymbolicLink()) {
    return (
      `${current} is not a link made by Facta, so ${home} may belong to another program. ${advice} ` +
      "If it is not needed, delete it and run this again."
    );
  }
  if (await isFactaLink(current, layout)) return null;
  const target = resolve(home, await readlink(current));
  return (
    `${current} leads to ${target}, which is not a Facta version of this home, so ${home} may belong to another program. ${advice} ` +
    "If the link is not needed, delete it and run this again."
  );
}
