import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { createSystemClock } from "../adapters/clock-system/index.ts";
import { createNobleCrypto, KeyFileError, readKeyFile } from "../adapters/crypto-noble/index.ts";
import { checkModelFiles, ensureModel } from "../adapters/embedder-onnx/model-files.ts";
import { createHttpTransport } from "../adapters/transport-http/transport-http.ts";
import { draftSyncIdentity, repairBootstrapOps, type SyncIdentityDeps } from "../app/sync-identity.ts";
import { hookSync } from "../app/sync/hooks.ts";
import { createSyncService, type SyncService } from "../app/sync/index.ts";
import { registeredOrigin, RelayChangeError } from "../app/sync/relay-origin.ts";
import { listDevices, type DeviceRow } from "../app/device-list.ts";
import { commitDeviceAdd } from "../app/trust-ops.ts";
import { pairJoiner } from "../app/join.ts";
import { ADD_UNCONFIRMED, pairInitiator } from "../app/pair.ts";
import { PairingRefusedError, type PairingDeps, type PairResult, type PairSync, type PairUi } from "../app/pairing-channel.ts";
import { localSeed } from "../core/hlc.ts";
import type { Store } from "../core/ports/index.ts";
import { endJoinPause, loadConfig } from "../home/config.ts";
import { readDaemonInfo } from "../home/daemon-info.ts";
import { loadOrCreateDeviceIdentity } from "../home/identity.ts";
import { factaPaths, type FactaPaths } from "../home/paths.ts";
import { checkingJoin, refuseCutShortJoin } from "../daemon/sync-join.ts";
import { refuseUnfinishedReset } from "../daemon/sync-reset.ts";
import { DaemonConnectionError, DaemonHandshakeTimeoutError, type DaemonClient } from "../ipc/client.ts";
import { FACTA_VERSION } from "../ipc/version.ts";
import { checkCreateToken, takeCreateToken } from "./create-token.ts";
import { openDaemon, within } from "./daemon-probe.ts";
import { exec } from "./exec.ts";
import { DaemonRefusedError, type InitContext, type RelaySetup, type SyncSetup } from "./init-steps/contract.ts";
import { joinRelaySettings } from "./join-settings.ts";
import { installLayout } from "./install/layout.ts";
import { chooseNode } from "./install/node-path.ts";
import { terminalPrompt } from "./prompts/terminal.ts";
import { createServiceFor } from "./service-access.ts";

/*
 * The CLI's composition root: with `device-wire.ts`, the only CLI files that reach an adapter; only
 * this one reaches the relay.
 * `commands/init.ts` imports it after the platform check, `commands/relay.ts` for the relay.
 */

const SHUTDOWN_WAIT_MS = 5_000;
/** How long a started daemon has to report its version (#27). */
const START_WAIT_MS = 10_000;
/** Code points: at most 64 UTF-16 code units, the limit of `DeviceAdd.name`. */
const MAX_DEVICE_NAME = 32;

/** The key file as it is, or null when there is none. Writes nothing. */
export function peekKeys(home: string): ReturnType<typeof readKeyFile> | null {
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
export async function withSyncDeps<T>(paths: FactaPaths, run: (deps: SyncIdentityDeps) => Promise<T>): Promise<T> {
  const device = await loadOrCreateDeviceIdentity(paths);
  return withStore(paths, async (store) => {
    const crypto = createNobleCrypto({ factaHome: paths.home });
    const clock = createSystemClock({ seed: localSeed(await store.ops.frontier(), device.deviceId, Date.now()) });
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
export const deviceNameFrom = (host: string): string => Array.from(host).slice(0, MAX_DEVICE_NAME).join("") || "device";

export function createSyncSetup(paths: FactaPaths, deviceName: string = hostname()): SyncSetup {
  const name = deviceNameFrom(deviceName);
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

type RelayState = Awaited<ReturnType<RelaySetup["state"]>>;

/** Throws `RelayChangeError` when the group is registered on another relay than `url`. */
async function relayState(paths: FactaPaths, url: string): Promise<RelayState> {
  const keys = peekKeys(paths.home)?.state;
  if (keys === undefined || keys.recovery === null) return "no-keys";
  const origin = existsSync(paths.db) ? await withStore(paths, registeredOrigin) : undefined;
  if (origin !== undefined && origin !== url) throw new RelayChangeError(origin);
  if (keys.bootstrap) return "unregistered";
  return origin === undefined ? "unverified" : "registered";
}

export function httpTransportFor(url: string, syncGroupId: string, { crypto, clock, device }: SyncIdentityDeps) {
  return createHttpTransport({
    baseUrl: url,
    syncGroupId,
    deviceId: device.deviceId,
    sign: (message) => crypto.sign(message),
    nowMs: () => clock.wallMs(),
    nonce: () => randomBytes(16).toString("base64url"),
  });
}

/** For use without a daemon: the same service the daemon runs, over the same store. */
export function syncServiceFor(paths: FactaPaths, url: string, deps: SyncIdentityDeps): SyncService {
  const { crypto, store, clock, device } = deps;
  refuseUnfinishedReset(crypto);
  const syncGroupId = (): string => crypto.group()?.syncGroupId ?? device.syncGroupId;
  const pendingJoin = async () => (await loadConfig(paths)).sync.pendingJoin;
  const service = createSyncService({
    store,
    transport: httpTransportFor(url, syncGroupId(), deps),
    relayOrigin: url,
    crypto,
    clock,
    localDeviceId: device.deviceId,
    currentSyncGroupId: syncGroupId,
    // The daemon embeds what was pulled here when it next starts, and there is no log to write.
    afterCommit: () => undefined,
    log: () => undefined,
    joinPending: async () => (await pendingJoin()) !== undefined,
  });
  const checked = checkingJoin(service, {
    store,
    crypto,
    deviceId: device.deviceId,
    pendingJoin,
    endPause: () => endJoinPause(paths),
  });
  return hookSync(checked, {
    async registerGroup(next) {
      refuseCutShortJoin(crypto, await pendingJoin());
      return next();
    },
  });
}

async function registerHere(paths: FactaPaths, url: string, createToken?: string): Promise<void> {
  await withSyncDeps(paths, async (deps) => {
    await syncServiceFor(paths, url, deps).registerGroup({ createToken });
  });
}

export function createRelaySetup(paths: FactaPaths, url: string, createToken?: string): RelaySetup {
  if (createToken !== undefined) checkCreateToken(createToken);
  return {
    url,
    state: () => relayState(paths, url),
    // Never through the daemon: it speaks to the configured relay, and this one is not saved yet.
    verify: () => registerHere(paths, url),
    async register() {
      const client = await openDaemon(paths);
      if (client === null) return registerHere(paths, url, createToken);
      try {
        // Only when there is one: an older daemon refuses a parameter it does not know.
        await client.call("sync.register", createToken === undefined ? {} : { createToken });
      } finally {
        client.close();
      }
    },
    async requestSync() {
      const client = await openDaemon(paths);
      if (client === null) return "no-daemon";
      try {
        await client.call("sync.run", {});
        return "done";
      } finally {
        client.close();
      }
    },
  };
}

export function daemonAccess(paths: FactaPaths): InitContext["daemon"] {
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
  {
    systemNode = false,
    noService = false,
    relayUrl = null,
  }: { readonly systemNode?: boolean; readonly noService?: boolean; readonly relayUrl?: string | null } = {},
): Promise<InitContext> {
  // Before anything can start a program.
  const createToken = takeCreateToken(process.env);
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
    ...(relayUrl === null ? {} : { relay: createRelaySetup(paths, relayUrl, createToken) }),
    ...output,
  };
}

/** The relay, for `facta relay`: loaded on demand, so no other command pays for it at startup. */
export async function loadRelay() {
  return await import("@qvan-studio/facta-relay");
}

/** Longer than the key ring's recheck, so the daemon sees a key file this process just wrote. */
const KEY_RELOAD_MS = 1_100;

/**
 * Pairing's writes and sync cycles: the daemon's when one runs, so that one clock stamps this
 * device's ops and two processes never push, else done here. `settleMs` waits before a cycle of
 * the daemon's.
 */
function pairSync(paths: FactaPaths, url: string, deps: SyncIdentityDeps, settleMs: number): PairSync {
  async function through<T>(daemon: (client: DaemonClient) => Promise<T>, here: () => Promise<T>): Promise<T> {
    const client = await openDaemon(paths);
    if (client === null) return here();
    try {
      return await daemon(client);
    } finally {
      client.close();
    }
  }
  const cycle = (method: "sync.push" | "sync.pull" | "sync.run", here: (service: SyncService) => Promise<unknown>) =>
    (): Promise<unknown> =>
      through<unknown>(
        async (client) => {
          await new Promise((resolve) => setTimeout(resolve, settleMs));
          return client.call(method, {});
        },
        () => here(syncServiceFor(paths, url, deps)),
      );
  return {
    addDevice: (structure) =>
      through(
        async (client) => {
          const { key, kemPublicKey, name } = structure;
          try {
            return (await client.call("sync.addDevice", { key, kemPublicKey, name })).opId;
          } catch (error) {
            // An error the daemon answered with added nothing; a lost connection says neither.
            if (!(error instanceof DaemonConnectionError)) throw error;
            throw new PairingRefusedError(ADD_UNCONFIRMED, { cause: error });
          }
        },
        () => {
          const { crypto, store, clock, device } = deps;
          const syncGroupId = crypto.group()?.syncGroupId ?? device.syncGroupId;
          return commitDeviceAdd({ store, clock, deviceId: device.deviceId, syncGroupId }, structure);
        },
      ),
    push: cycle("sync.push", (service) => service.push()),
    pull: cycle("sync.pull", (service) => service.pull()),
    run: cycle("sync.run", async (service) => {
      await service.registerGroup();
      return service.syncOnce();
    }),
  };
}

/** The adapters of one side of pairing. The device must have its key file: `init` makes it. */
async function withPairingDeps<T>(
  paths: FactaPaths,
  how: { readonly url: string; readonly signal: AbortSignal; readonly settleMs: number },
  run: (deps: PairingDeps) => Promise<T>,
): Promise<T> {
  if (peekKeys(paths.home) === null) throw new PairingRefusedError('run "facta init" on this device first');
  return withSyncDeps(paths, (deps) =>
    run({
      crypto: deps.crypto,
      store: deps.store,
      clock: deps.clock,
      // Pairing calls are unsigned and name no group.
      mailbox: httpTransportFor(how.url, deps.device.syncGroupId, deps).pairing,
      sync: pairSync(paths, how.url, deps, how.settleMs),
      deviceId: deps.device.deviceId,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      signal: how.signal,
      log: () => undefined,
    }),
  );
}

export function pairFromHere(paths: FactaPaths, url: string, ui: PairUi, signal: AbortSignal): Promise<PairResult> {
  return withPairingDeps(paths, { url, signal, settleMs: 0 }, (deps) => pairInitiator(deps, ui));
}

export function joinFromHere(
  paths: FactaPaths,
  input: { readonly code: string; readonly relayUrl: string },
  ui: PairUi,
  signal: AbortSignal,
  deviceName: string = hostname(),
): Promise<PairResult> {
  const how = { url: input.relayUrl, signal, settleMs: KEY_RELOAD_MS };
  const relay = joinRelaySettings(paths);
  return withPairingDeps(paths, how, (deps) =>
    pairJoiner({ ...deps, deviceName: deviceNameFrom(deviceName), relay }, ui, input),
  );
}

export { joinRelaySettings };

export async function listDevicesAt(paths: FactaPaths): Promise<readonly DeviceRow[]> {
  if (peekKeys(paths.home) === null) return [];
  return withSyncDeps(paths, listDevices);
}
