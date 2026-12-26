import type { InitContext } from "../init-steps/contract.ts";
import { isOwnEntry } from "../agents/own-entry.ts";
import { installLayout } from "../install/layout.ts";

/** Whether a script that an agent runs is this home's install. */
export function ownsScript({ paths, platform }: InitContext): (script: string) => boolean {
  const layout = installLayout(paths.home);
  return (script) => isOwnEntry(script, layout, platform);
}
