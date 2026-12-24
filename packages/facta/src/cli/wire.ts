import { homedir } from "node:os";
import { checkModelFiles, ensureModel } from "../adapters/embedder-onnx/model-files.ts";
import { readDaemonInfo } from "../home/daemon-info.ts";
import { factaPaths, type FactaPaths } from "../home/paths.ts";
import { DaemonHandshakeTimeoutError } from "../ipc/client.ts";
import { FACTA_VERSION } from "../ipc/version.ts";
import { openDaemon, within } from "./daemon-probe.ts";
import { exec } from "./exec.ts";
import { DaemonRefusedError, type InitContext } from "./init-steps/contract.ts";
import { installLayout } from "./install/layout.ts";
import { chooseNode } from "./install/node-path.ts";
import { createServiceFor } from "./service-access.ts";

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
      // The refusing daemon's own message tells the user to run `facta upgrade`, which may be what runs here.
      const client = await openDaemon(paths, SHUTDOWN_WAIT_MS).catch(async (error: unknown) => {
        if (error instanceof DaemonHandshakeTimeoutError) throw error;
        throw new DaemonRefusedError((await readDaemonInfo(paths))?.pid ?? null);
      });
      if (client === null) return;
      try {
        await within(client.call("daemon.shutdown", {}), SHUTDOWN_WAIT_MS);
      } finally {
        client.close();
      }
    },
  };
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
    noService,
    startTimeoutMs: START_WAIT_MS,
    ...output,
  };
}
