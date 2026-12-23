import { readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { INSTALL_JSON_FILE } from "./install-paths.ts";

/*
 * The installed entry finds its own home: exec-form hooks cannot set FACTA_HOME on Windows.
 */

/** `install.json` in a version directory, written by `facta init`. */
export const InstallJsonSchema = z.looseObject({
  version: z.string(),
  factaHome: z.string().refine((path) => isAbsolute(path)),
  nodePath: z.string(),
  installedAt: z.iso.datetime(),
  sourceKind: z.enum(["nested", "hoisted"]),
});
export type InstallJson = z.infer<typeof InstallJsonSchema>;

/** From `<v>/node_modules/@qvan-studio/facta/bin/facta.js`, the version directory is the fifth one up. */
const MAX_LEVELS = 5;

/** The parsed `install.json` of `dir`, or null when it is missing or unusable. */
export async function readInstallJson(dir: string): Promise<InstallJson | null> {
  try {
    const parsed = InstallJsonSchema.safeParse(JSON.parse(await readFile(join(dir, INSTALL_JSON_FILE), "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The `factaHome` of the installed version that holds `entryPath`, or null. Never throws. */
export async function resolveInstalledHome(entryPath: string | undefined): Promise<string | null> {
  if (entryPath === undefined) return null;
  let dir: string;
  try {
    dir = dirname(await realpath(entryPath));
  } catch {
    return null;
  }
  for (let level = 0; level < MAX_LEVELS; level++) {
    const install = await readInstallJson(dir);
    if (install !== null) return install.factaHome;
    dir = dirname(dir);
  }
  return null;
}
