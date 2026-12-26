import { npxCommand } from "../home/npx-command.ts";
import { defaultFactaHome } from "../home/paths.ts";
import type { InitContext } from "./init-steps/contract.ts";
import { withVariables, type Variables } from "./shell-word.ts";

/*
 * The `npx` command that reaches this home. An installed copy knows its home from its launcher or
 * `install.json`; an `npx` copy knows only `FACTA_HOME`, so the printed line has to carry it.
 */

export function npxForHome(
  { paths, userHome, platform }: Pick<InitContext, "paths" | "userHome" | "platform">,
  args: string,
  variables: Variables = {},
): string {
  const home = paths.home === defaultFactaHome(userHome) ? {} : { FACTA_HOME: paths.home };
  return withVariables({ ...variables, ...home }, npxCommand(args), platform);
}
