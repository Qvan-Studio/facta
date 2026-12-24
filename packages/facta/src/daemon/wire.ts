import { fileURLToPath } from "node:url";
import { createOnnxEmbedder } from "../adapters/embedder-onnx/index.ts";
import { createSystemClock } from "../adapters/clock-system/index.ts";
import { createNobleCrypto } from "../adapters/crypto-noble/index.ts";
import { createSqliteStore } from "../adapters/sqlite/index.ts";
import { createMemoryService, type AppDeps, type MemoryService } from "../app/index.ts";
import { repairBootstrapOps } from "../app/sync-identity.ts";
import { latestHlc } from "../core/hlc.ts";
import type { Clock, Embedder, Store } from "../core/ports/index.ts";
import type { FactaConfig } from "../home/config.ts";
import { loadOrCreateDeviceIdentity } from "../home/identity.ts";
import type { FactaPaths } from "../home/paths.ts";
import type { MemoryCounts } from "../ipc/methods.ts";
import { loadViewerAssets, missingViewerAssets, type ViewerAssets } from "../viewer/assets.ts";
import { createViewerRuntime, type ViewerRuntime } from "../viewer/runtime.ts";
import { disabledHandoff, type TranscriptHandoff } from "./extraction-handoff.ts";
import type { Logger } from "./log.ts";

/*
 * The composition root: the only daemon file that builds adapters (dependency-cruiser enforces
 * it). `main.ts` reaches the lock through the re-exports below, not through an adapter import.
 */

export { acquireProcessLock as acquireDaemonLock, LockHeldError, type ProcessLock } from "../adapters/sqlite/process-lock.ts";

export interface DaemonRuntime {
  services: MemoryService;
  deps: AppDeps;
  /** Where finished transcripts go; disabled until extraction (#24). */
  handoff: TranscriptHandoff;
  /** Launch codes, sessions and the page's files. */
  viewer: ViewerRuntime;
  /** Versions still waiting for a vector of the active embedder. */
  embedBacklog(): Promise<number>;
  /** Live memories per scope, for `daemon.status`. */
  memoryCounts(): Promise<MemoryCounts>;
  /** Loads the model. Never awaited before listening. */
  warmUp(): Promise<void>;
  /** Closes the store. */
  close(): Promise<void>;
}

/** Tests only: replace single adapters. Production passes none. */
export interface WireOverrides {
  embedder?: Embedder & { warmUp?: () => Promise<void> };
  store?: Store;
  clock?: Clock;
  viewerAssets?: ViewerAssets;
}

export interface WireOptions {
  paths: FactaPaths;
  config: FactaConfig;
  log: Logger;
  overrides?: WireOverrides;
}

async function countMemories(store: Store): Promise<MemoryCounts> {
  const byScope = (await store.memories.scopeCounts())
    .filter(({ live }) => live > 0)
    .map(({ scope, live }) => ({ scope, count: live }));
  return { total: byScope.reduce((sum, { count }) => sum + count, 0), byScope };
}

/** Sync being broken must not stop local memory: the failure is logged by name only. */
async function repairSync(factaHome: string, store: Store, log: Logger): Promise<void> {
  try {
    const crypto = createNobleCrypto({ factaHome });
    if ((await repairBootstrapOps({ crypto, store })) === "repaired") log.info("sync bootstrap ops restored");
  } catch (error) {
    log.warn("sync keys unavailable", { errName: error instanceof Error ? error.name : "unknown" });
  }
}

/** The build puts the page's files in `dist/viewer/`, beside `dist/daemon/`. */
const VIEWER_DIR = fileURLToPath(new URL("../viewer/", import.meta.url));

/** A broken package still starts: the viewer is one feature, and the log says why it fails. */
async function builtViewerAssets(log: Logger): Promise<ViewerAssets> {
  const assets = await loadViewerAssets(VIEWER_DIR);
  const missing = missingViewerAssets(assets);
  if (missing.length > 0) log.warn("viewer files are missing; the viewer will not work", { missing: missing.join(", ") });
  return assets;
}

async function wireViewer(clock: Clock, assets: ViewerAssets | undefined, log: Logger): Promise<ViewerRuntime> {
  return createViewerRuntime({
    now: () => clock.wallMs(),
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
    assets: assets ?? (await builtViewerAssets(log)),
  });
}

export async function wireDaemon(opts: WireOptions): Promise<DaemonRuntime> {
  const { paths, overrides = {} } = opts;
  const device = await loadOrCreateDeviceIdentity(paths);
  // The ONNX embedder loads nothing until its first embed, so startup stays fast.
  const embedder = overrides.embedder ?? createOnnxEmbedder({ modelsDir: paths.modelsDir });
  const store =
    overrides.store ??
    (await createSqliteStore({
      path: paths.db,
      vectorIndex: { fingerprint: embedder.fingerprint, dimensions: embedder.dimensions },
    }));
  await repairSync(paths.home, store, opts.log); // before the clock is seeded from the op log
  const clock = overrides.clock ?? createSystemClock({ seed: latestHlc(await store.ops.frontier()) });
  const deps: AppDeps = { store, embedder, clock, device };
  opts.log.info("daemon wired", { fingerprint: embedder.fingerprint });
  return {
    services: createMemoryService(deps),
    deps,
    handoff: disabledHandoff,
    viewer: await wireViewer(clock, overrides.viewerAssets, opts.log),
    embedBacklog: () => store.vectors.backlog(embedder.fingerprint),
    memoryCounts: () => countMemories(store),
    warmUp: async () => {
      if ("warmUp" in embedder && typeof embedder.warmUp === "function") await embedder.warmUp();
    },
    close: () => store.close(),
  };
}
