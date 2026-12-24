import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { createSystemClock } from "../../src/adapters/clock-system/index.ts";
import { createNobleCrypto } from "../../src/adapters/crypto-noble/index.ts";
import { createFakeEmbedder } from "../../src/adapters/embedder-fake/fake-embedder.ts";
import { createSqliteStore } from "../../src/adapters/sqlite/index.ts";
import { buildOp } from "../../src/app/build-op.ts";
import { commitOps } from "../../src/app/commit.ts";
import { draftSyncIdentity } from "../../src/app/sync-identity.ts";
import type { Clock } from "../../src/core/ports/index.ts";
import { startDaemon, type RunningDaemon } from "../../src/daemon/daemon.ts";
import type { Logger } from "../../src/daemon/log.ts";
import { acquireDaemonLock, wireDaemon, type DaemonRuntime } from "../../src/daemon/wire.ts";
import { loadConfig } from "../../src/home/config.ts";
import { loadOrCreateDeviceIdentity } from "../../src/home/identity.ts";
import { factaPaths, type FactaPaths } from "../../src/home/paths.ts";
import { ensureToken } from "../../src/home/token.ts";
import { connectDaemon, type DaemonClient } from "../../src/ipc/client.ts";
import { FACTA_VERSION } from "../../src/ipc/version.ts";

/*
 * Temporary homes with real sync keys, and daemons on them wired by `daemon/wire.ts`: real SQLite,
 * real socket, system clock, fake embedder.
 */

const silent: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };

export interface SyncDaemon {
  readonly paths: FactaPaths;
  readonly runtime: DaemonRuntime;
  readonly client: DaemonClient;
}

async function withKeys<T>(paths: FactaPaths, run: (parts: Parts) => Promise<T>): Promise<T> {
  const made = await openParts(paths);
  try {
    return await run(made);
  } finally {
    await made.store.close();
  }
}

type Parts = Awaited<ReturnType<typeof openParts>>;

async function openParts(paths: FactaPaths) {
  const device = await loadOrCreateDeviceIdentity(paths);
  const crypto = createNobleCrypto({ factaHome: paths.home });
  const store = await createSqliteStore({ path: paths.db });
  return { device, crypto, store, clock: createSystemClock() };
}

/** The first device of a group: recovery keys and the bootstrap, not yet registered. Its phrase. */
export const startGroupIn = (paths: FactaPaths): Promise<string> =>
  withKeys(paths, async ({ device, crypto, store, clock }) => {
    const draft = draftSyncIdentity({ crypto, store, clock, device }, { deviceName: "laptop" });
    await draft.commit();
    return draft.phrase;
  });

/** What pairing (#36) will do: trust the peer, and hand it the group and the epoch key. */
export const enrollIn = (host: FactaPaths, peer: FactaPaths): Promise<void> =>
  withKeys(host, (a) =>
    withKeys(peer, async (b) => {
      const { deviceId, kemPublicKey } = b.crypto.device();
      const structure = { type: "device-add/v1" as const, key: deviceId, kemPublicKey, name: "desktop" };
      await commitOps(a.store, [buildOp(a, structure, null)]);
      const epochId = a.crypto.currentEpochId() as string;
      await b.crypto.unwrapKey(epochId, a.crypto.wrapKey(epochId, kemPublicKey));
      await b.crypto.adoptGroup(a.crypto.group()!, epochId);
    }),
  );

export function useSyncHomes() {
  const homes: string[] = [];
  const stops: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const stop of stops.splice(0).reverse()) await stop();
    await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
  });

  const home = async (config?: object): Promise<FactaPaths> => {
    const dir = await mkdtemp(join(tmpdir(), "f-"));
    homes.push(dir);
    const paths = factaPaths({ FACTA_HOME: dir });
    if (config !== undefined) await writeFile(paths.config, JSON.stringify(config));
    return paths;
  };

  const daemon = async (paths: FactaPaths, log: Logger = silent, clock?: Clock): Promise<SyncDaemon> => {
    const lock = acquireDaemonLock(paths.lock);
    const token = await ensureToken(paths);
    const config = await loadConfig(paths);
    const overrides = {
      embedder: createFakeEmbedder(),
      viewerAssets: new Map(),
      userHome: paths.home,
      ...(clock === undefined ? {} : { clock }),
    };
    const runtime = await wireDaemon({ paths, config, log, overrides });
    const running: RunningDaemon = await startDaemon({ paths, config, runtime, lock, token, log, daemonVersion: FACTA_VERSION });
    stops.push(() => running.stop("test"));
    const client = await connectDaemon({ socketPath: paths.socket, token });
    stops.push(async () => client.close());
    return { paths, runtime, client };
  };

  return { home, daemon };
}
