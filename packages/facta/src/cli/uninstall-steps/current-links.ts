import { lstat, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { readVersionLink } from "../install/current-link.ts";
import { installLayout, type InstallLayout } from "../install/layout.ts";
import { isFactaVersion, isLeftoverOf } from "../install/prune-versions.ts";

/* `current`, and what a killed switch left beside it. Another program may keep a link so named. */

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "";

/** True when `link` leads into this home's `versions/`, to a version of Facta's or to nothing. */
async function isFactaLink(link: string, layout: InstallLayout): Promise<boolean> {
  const version = await readVersionLink(link, layout);
  if (version === null) return false;
  const target = layout.versionDir(version);
  const gone = await lstat(target).then(
    () => false,
    (error: unknown) => errorCode(error) === "ENOENT",
  );
  return gone || (await isFactaVersion(target));
}

/** The paths of the links that are Facta's to remove. */
export async function factaLinks(home: string): Promise<string[]> {
  const layout = installLayout(home);
  const current = basename(layout.current);
  const names = await readdir(home).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  });
  const links = names
    .filter((name) => name === current || isLeftoverOf(name, (base) => base === current))
    .map((name) => join(home, name));
  const own = await Promise.all(links.map((link) => isFactaLink(link, layout)));
  return links.filter((_link, index) => own[index]);
}
