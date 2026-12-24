/*
 * `facta hook` as `dist/hook-bundle.js`: the build makes this file and all it imports into one, so
 * that every prompt loads one file. `bin/facta.js` runs it without `cli/main.ts`.
 */

import { adoptInstalledHome } from "./adopt-home.ts";
import { run } from "./commands/hook.ts";

export async function main(args: readonly string[]): Promise<number> {
  await adoptInstalledHome();
  return run(args);
}
