import { homedir, hostname, userInfo } from "node:os";
import { checkModelFiles, ensureModel } from "../adapters/embedder-onnx/model-files.ts";
import { readDaemonInfo } from "../home/daemon-info.ts";
import { factaPaths, type FactaPaths } from "../home/paths.ts";
import { DaemonHandshakeTimeoutError } from "../ipc/client.ts";
import { FACTA_VERSION } from "../ipc/version.ts";
import { serviceDaemon } from "./daemon-control.ts";
import { openDaemon, within } from "./daemon-probe.ts";
import { exec } from "./exec.ts";
import { DaemonRefusedError, type InitContext } from "./init-steps/contract.ts";
import { installLayout } from "./install/layout.ts";
import { chooseNode } from "./install/node-path.ts";
import { serviceFs } from "./service/fs.ts";
import { createServiceManager } from "./service/index.ts";
import type { ServiceManager } from "./service/types.ts";

/*
 * The CLI's composition root: the only CLI file that reaches an adapter. `commands/init.ts` imports
 * it after the platform check.
 */

const SHUTDOWN_WAIT_MS = 5_000;
/** How long a started daemon has to report its version (#27). */
const START_WAIT_MS = 10_000;

function daemonAccess(paths: FactaPaths): InitContext["daemon"] {
  return {
    async version() {
      try {
        const client = await openDaemon(paths);
        client?.close();
        return client?.daemonVersion ?? null;
      } catch (error) {
        const info = await readDaemonInfo(paths);
        // Busy, not refusing: daemon.json says which version it is, and `shutdown` waits longer.
        if (error instanceof DaemonHandshakeTimeoutError && info !== null) return info.daemonVersion;
        throw new DaemonRefusedError(info?.pid ?? null);
      }
    },
    async shutdown() {
      const client = await openDaemon(paths, SHUTDOWN_WAIT_MS);
      if (client === null) return;
      try {
        await within(client.call("daemon.shutdown", {}), SHUTDOWN_WAIT_MS);
      } finally {
        client.close();
      }
    },
  };
}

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

export async function createInitContext(
  output: Pick<InitContext, "print" | "progress">,
  { systemNode = false, noService = false }: { readonly systemNode?: boolean; readonly noService?: boolean } = {},
): Promise<InitContext> {
  const paths = factaPaths();
  const layout = installLayout(paths.home);
  const node = await chooseNode({
    layout,
    version: FACTA_VERSION,
    execPath: process.execPath,
    variables: { ...process.config.variables },
    systemNode,
    platform: process.platform,
  });
  return {
    paths,
    env: process.env,
    userHome: homedir(),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.versions.node,
    nodePath: node.nodePath,
    nodeCopyFrom: node.copyFrom,
    entryPath: process.argv[1] ?? "",
    factaEntry: layout.entry,
    version: FACTA_VERSION,
    exec,
    model: {
      check: () => checkModelFiles(paths.modelsDir),
      ensure: async (onProgress) => {
        await ensureModel(paths.modelsDir, onProgress === undefined ? {} : { onProgress });
      },
    },
    daemon: daemonAccess(paths),
    service: createServiceFor(paths),
    installService: !noService,
    startTimeoutMs: START_WAIT_MS,
    ...output,
  };
}
