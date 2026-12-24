import { homedir, hostname, userInfo } from "node:os";
import type { FactaPaths } from "../home/paths.ts";
import { serviceDaemon } from "./daemon-control.ts";
import { exec } from "./exec.ts";
import { serviceFs } from "./service/fs.ts";
import { createServiceManager } from "./service/index.ts";
import type { ServiceManager } from "./service/types.ts";

/*
 * This machine's user service, for `cli/wire.ts` and the MCP shim. It reaches no adapter, so the shim
 * loads it when it starts: it runs from `versions/<v>`, which a later upgrade prunes.
 */

/** Only Windows' task definition uses the name; a uid without a user record must not stop `init`. */
function currentUsername(): string {
  try {
    return userInfo().username;
  } catch {
    return process.env.USERNAME ?? process.env.USER ?? "user";
  }
}

/** The user service of this home, or null on a platform without a service manager. */
export function createServiceFor(paths: FactaPaths): ServiceManager | null {
  return createServiceManager(process.platform, {
    exec,
    fs: serviceFs,
    user: {
      uid: process.getuid?.() ?? -1,
      username: currentUsername(),
      domain: process.env.USERDOMAIN ?? hostname(),
    },
    daemon: serviceDaemon(paths),
    home: paths.home,
    userHome: homedir(),
    env: process.env,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });
}

/**
 * The shim's `startService`. True when a service is installed for this home: the shim then never
 * spawns a daemon of its own, also when this start fails. Without a definition no command runs.
 */
export async function startInstalledService(paths: FactaPaths, service = createServiceFor(paths)): Promise<boolean> {
  const state = await service?.state().catch(() => null);
  if (state !== "running" && state !== "stopped") return false;
  await service?.start().catch(() => undefined); // the shim's own wait reports a daemon that never answers
  return true;
}
