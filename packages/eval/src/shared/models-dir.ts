import { homedir } from "node:os";
import { join } from "node:path";

/** `$FACTA_HOME/models`, else `~/.facta/models`. An empty FACTA_HOME counts as unset. */
export function resolveModelsDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env["FACTA_HOME"];
  return join(home === undefined || home === "" ? join(homedir(), ".facta") : home, "models");
}
