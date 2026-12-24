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

/*
 * The CLI's composition root: the only CLI file that reaches an adapter. `commands/init.ts` imports
 * it after the platform check.
 */

const SHUTDOWN_WAIT_MS = 5_000;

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

export async function createInitContext(
  output: Pick<InitContext, "print" | "progress">,
  { systemNode = false }: { readonly systemNode?: boolean } = {},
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
    ...output,
  };
}
