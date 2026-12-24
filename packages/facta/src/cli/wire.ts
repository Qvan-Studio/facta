import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { createSystemClock } from "../adapters/clock-system/index.ts";
import { createNobleCrypto, KeyFileError, readKeyFile } from "../adapters/crypto-noble/index.ts";
import { checkModelFiles, ensureModel } from "../adapters/embedder-onnx/model-files.ts";
import { draftSyncIdentity, repairBootstrapOps, type SyncIdentityDeps } from "../app/sync-identity.ts";
import { latestHlc } from "../core/hlc.ts";
import type { Store } from "../core/ports/index.ts";
import { readDaemonInfo } from "../home/daemon-info.ts";
import { loadOrCreateDeviceIdentity } from "../home/identity.ts";
import { factaPaths, type FactaPaths } from "../home/paths.ts";
import { DaemonHandshakeTimeoutError } from "../ipc/client.ts";
import { FACTA_VERSION } from "../ipc/version.ts";
import { openDaemon, within } from "./daemon-probe.ts";
import { exec } from "./exec.ts";
import { DaemonRefusedError, type InitContext, type SyncSetup } from "./init-steps/contract.ts";
import { installLayout } from "./install/layout.ts";
import { chooseNode } from "./install/node-path.ts";
import { terminalPrompt } from "./prompts/terminal.ts";
import { createServiceFor } from "./service-access.ts";

/*
 * The CLI's composition root: the only CLI file that reaches an adapter or the relay.
 * `commands/init.ts` imports it after the platform check, `commands/relay.ts` for the relay.
 */

const SHUTDOWN_WAIT_MS = 5_000;
/** How long a started daemon has to report its version (#27). */
const START_WAIT_MS = 10_000;
/** Code points: at most 64 UTF-16 code units, the limit of `DeviceAdd.name`. */
const MAX_DEVICE_NAME = 32;

/** The key file as it is, or null when there is none. Writes nothing. */
function peekKeys(home: string): ReturnType<typeof readKeyFile> | null {
  try {
    return readKeyFile(home);
  } catch (error) {
    if (error instanceof KeyFileError && error.code === "missing") return null;
    throw error;
  }
}

async function withStore<T>(paths: FactaPaths, run: (store: Store) => Promise<T>): Promise<T> {
  // Loaded here, not at the top: a Node without `node:sqlite` must still load this file.
  const { createSqliteStore } = await import("../adapters/sqlite/index.ts");
  const store = await createSqliteStore({ path: paths.db });
  try {
    return await run(store);
  } finally {
    await store.close();
  }
}

/** The adapters of the bootstrap service. The `identity` step has made the key file by now. */
async function withSyncDeps<T>(paths: FactaPaths, run: (deps: SyncIdentityDeps) => Promise<T>): Promise<T> {
  const device = await loadOrCreateDeviceIdentity(paths);
  return withStore(paths, async (store) => {
    const crypto = createNobleCrypto({ factaHome: paths.home });
    const clock = createSystemClock({ seed: latestHlc(await store.ops.frontier()) });
    return run({ crypto, store, clock, device });
  });
}

async function syncStatus(paths: FactaPaths): Promise<Awaited<ReturnType<SyncSetup["status"]>>> {
  const state = peekKeys(paths.home)?.state;
  if (state === undefined || state.recovery === null) return "none";
  const ops = state.bootstrap?.ops ?? [];
  if (ops.length === 0) return "ready";
  if (!existsSync(paths.db)) return "needs-repair";
  const stored = await withStore(paths, (store) => Promise.all(ops.map((op) => store.ops.header(op.header.opId))));
  return stored.every((header) => header !== null) ? "ready" : "needs-repair";
}

/** Reads the file afresh: after a failed write, what the adapter holds in memory may be behind it. */
async function holdsPhrase(paths: FactaPaths, phrase: string): Promise<boolean> {
  const stored = peekKeys(paths.home)?.state.recovery?.signPublicKey;
  if (stored === undefined) return false;
  const session = createNobleCrypto({ factaHome: paths.home }).recovery.open(phrase);
  try {
    return session.publicKeys.signPublicKey === stored;
  } finally {
    session.dispose();
  }
}

export function createSyncSetup(paths: FactaPaths, deviceName: string = hostname()): SyncSetup {
  const name = Array.from(deviceName).slice(0, MAX_DEVICE_NAME).join("") || "device";
  return {
    status: () => syncStatus(paths),
    holds: (phrase) => holdsPhrase(paths, phrase),
    repair: () => withSyncDeps(paths, async (deps) => (await repairBootstrapOps(deps)) === "repaired"),
    draft: (use) =>
      withSyncDeps(paths, async (deps) => {
        const draft = draftSyncIdentity(deps, { deviceName: name });
        try {
          return await use(draft);
        } finally {
          draft.discard();
        }
      }),
  };
}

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
    prompt: terminalPrompt(process.stdin, process.stdout),
    sync: createSyncSetup(paths),
    ...output,
  };
}

/** The relay, for `facta relay`: loaded on demand, so no other command pays for it at startup. */
export async function loadRelay() {
  return await import("@qvan-studio/facta-relay");
}
