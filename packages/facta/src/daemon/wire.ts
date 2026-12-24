import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOnnxEmbedder } from "../adapters/embedder-onnx/index.ts";
import { createSystemClock } from "../adapters/clock-system/index.ts";
import { createNobleCrypto } from "../adapters/crypto-noble/index.ts";
import { createOllamaExtractor } from "../adapters/extractor-ollama/ollama-extractor.ts";
import { createOpenAiCompatibleExtractor } from "../adapters/extractor-openai-compatible/openai-compatible-extractor.ts";
import { openSqliteExtractionQueue } from "../adapters/sqlite/extraction-queue.ts";
import { createSqliteStore } from "../adapters/sqlite/index.ts";
import { createHttpTransport } from "../adapters/transport-http/transport-http.ts";
import { createMemoryService, prune, type AppDeps, type MemoryService } from "../app/index.ts";
import type { OpenLogGate } from "../app/deps.ts";
import { createRetentionService } from "../app/retention.ts";
import { repairBootstrapOps } from "../app/sync-identity.ts";
import { localSeed } from "../core/hlc.ts";
import { newUuidV7 } from "../core/op/ids.ts";
import { ExtractorError, type Clock, type Crypto, type Embedder, type Extractor, type Store, type Transport } from "../core/ports/index.ts";
import {
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OLLAMA_MODEL,
  endJoinPause,
  extractionEnabled,
  isLoopbackUrl,
  loadConfig,
  type ExtractionConfig,
  type FactaConfig,
} from "../home/config.ts";
import { loadOrCreateDeviceIdentity } from "../home/identity.ts";
import type { FactaPaths } from "../home/paths.ts";
import type { ExtractionStatus, MemoryCounts } from "../ipc/methods.ts";
import { loadViewerAssets, missingViewerAssets, type ViewerAssets } from "../viewer/assets.ts";
import { createViewerRuntime, type ViewerRuntime } from "../viewer/runtime.ts";
import { disabledHandoff, type TranscriptHandoff } from "./extraction-handoff.ts";
import { createQueueHandoff } from "./extraction/queue-handoff.ts";
import { createTranscriptReader } from "./extraction/transcript-reader.ts";
import { HOUSEKEEPING_RETENTION_MS, startExtractionWorker } from "./extraction/worker.ts";
import { watchLocalWrites } from "./local-writes.ts";
import type { Logger } from "./log.ts";
import { createPruneSchedule, type PruneSchedule } from "./prune-schedule.ts";
import { createDaemonSync, type DaemonSync } from "./sync.ts";

/*
 * The composition root: the only daemon file that builds adapters (dependency-cruiser enforces
 * it). `main.ts` reaches the lock through the re-exports below, not through an adapter import.
 */

export { acquireProcessLock as acquireDaemonLock, LockHeldError, type ProcessLock } from "../adapters/sqlite/process-lock.ts";

export interface DaemonRuntime {
  services: MemoryService;
  deps: AppDeps;
  /** Where finished transcripts go; skips them unless extraction is on. */
  handoff: TranscriptHandoff;
  /** Set only while extraction is on. */
  extractionStatus?(): Promise<ExtractionStatus>;
  /** Launch codes, sessions and the page's files. */
  viewer: ViewerRuntime;
  /** Versions still waiting for a vector of the active embedder. */
  embedBacklog(): Promise<number>;
  /** Live memories per scope, for `daemon.status`. */
  memoryCounts(): Promise<MemoryCounts>;
  /** Loads the model. Never awaited before listening. */
  warmUp(): Promise<void>;
  /** The sync loop and what `sync.*` asks of it. */
  sync: DaemonSync;
  /** The daily prune; `close` stops it. */
  pruning: Pick<PruneSchedule, "start">;
  /** Stops the prune schedule, the sync loop and the extraction worker, and closes the store. */
  close(): Promise<void>;
}

/** Tests only: replace single adapters. Production passes none. */
export interface WireOverrides {
  embedder?: Embedder & { warmUp?: () => Promise<void> };
  store?: Store;
  clock?: Clock;
  viewerAssets?: ViewerAssets;
  /** Where the API key is read from; default `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Holds the default transcript root, `.claude/projects`; default the OS home. */
  userHome?: string;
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
async function repairSync(factaHome: string, store: Store, log: Logger): Promise<Crypto | null> {
  try {
    const crypto = createNobleCrypto({ factaHome });
    if ((await repairBootstrapOps({ crypto, store })) === "repaired") log.info("sync bootstrap ops restored");
    return crypto;
  } catch (error) {
    log.warn("sync keys unavailable", { errName: error instanceof Error ? error.name : "unknown" });
    return null;
  }
}

/** Requests to a relay, signed with the device key; `signal` ends those in flight. */
function relayTransport(deviceId: string, syncGroupId: string, clock: Clock, signal: AbortSignal) {
  return (baseUrl: string, crypto: Crypto): Transport =>
    createHttpTransport({
      baseUrl,
      syncGroupId: crypto.group()?.syncGroupId ?? syncGroupId,
      deviceId,
      sign: (message) => crypto.sign(message),
      nowMs: () => clock.wallMs(),
      nonce: () => randomBytes(16).toString("base64url"),
      fetch: (input, init) =>
        fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal }),
    });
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

const STATUS_WINDOW_MS = 30 * 86_400_000;

interface Model {
  readonly extractor: Extractor;
  readonly provider: ExtractionConfig["provider"];
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKeyPresent: boolean;
}

/** Stands in while the key is missing: the job fails with a code and nothing is sent. */
function keylessExtractor(id: string): Extractor {
  return {
    id,
    extract: () => Promise.reject(new ExtractorError("missing_api_key", null, "the API key variable is empty")),
  };
}

function wireModel(config: ExtractionConfig, env: NodeJS.ProcessEnv, log: Logger): Model {
  const { provider } = config;
  const answerLog = (event: string, fields: Record<string, number>): void => log.warn(`extraction: ${event}`, fields);
  if (provider === "ollama") {
    const model = config.model ?? DEFAULT_OLLAMA_MODEL;
    const baseUrl = config.baseUrl ?? DEFAULT_OLLAMA_BASE_URL;
    return { extractor: createOllamaExtractor({ baseUrl, model, log: answerLog }), provider, model, baseUrl, apiKeyPresent: false };
  }
  // The config schema requires all three for this provider.
  const { baseUrl = "", model = "", apiKeyEnv = "" } = config;
  const apiKey = (env[apiKeyEnv] ?? "").trim();
  const extractor =
    apiKey === ""
      ? keylessExtractor(`${provider}:${model}`)
      : createOpenAiCompatibleExtractor({ baseUrl, model, apiKey, log: answerLog });
  return { extractor, provider, model, baseUrl, apiKeyPresent: apiKey !== "" };
}

interface ExtractionParts {
  readonly opts: WireOptions;
  readonly config: ExtractionConfig;
  readonly services: MemoryService;
  readonly clock: Clock;
}

async function wireExtraction({ opts, config, services, clock }: ExtractionParts) {
  const { paths, log, overrides = {} } = opts;
  const model = wireModel(config, overrides.env ?? process.env, log);
  if (!isLoopbackUrl(model.baseUrl)) {
    log.info("extraction: redacted transcripts are sent to a remote endpoint", { origin: new URL(model.baseUrl).origin });
  }
  const queue = await openSqliteExtractionQueue({ path: paths.db });
  const stopping = new AbortController();
  const now = (): number => clock.wallMs();
  const defaultRoot = join(overrides.userHome ?? homedir(), ".claude", "projects");
  const worker = startExtractionWorker(
    {
      queue,
      extractor: model.extractor,
      readTranscriptLines: createTranscriptReader([defaultRoot, ...(config.transcriptRoots ?? [])]),
      memory: services,
      now,
      log: (event, fields) => log.info(`extraction: ${event}`, fields),
    },
    stopping.signal,
  );
  return {
    handoff: createQueueHandoff(queue, worker, now, () => newUuidV7(now(), randomBytes(10))),
    async status(): Promise<ExtractionStatus> {
      const { done, ...counts } = await queue.counts(now() - STATUS_WINDOW_MS);
      const { provider, apiKeyPresent } = model;
      return { enabled: true, provider, model: model.model, apiKeyPresent, ...counts, doneLast30Days: done };
    },
    async stop(): Promise<void> {
      stopping.abort();
      await worker.done;
      await queue.close();
    },
  };
}

/** With extraction off there is no worker, so old job records are deleted here, once per start. */
async function deleteOldJobs(path: string, now: number, log: Logger): Promise<void> {
  try {
    const queue = await openSqliteExtractionQueue({ path });
    try {
      await queue.deleteFinishedBefore(now - HOUSEKEEPING_RETENTION_MS);
    } finally {
      await queue.close();
    }
  } catch (error) {
    log.warn("extraction: old job records not deleted", { errName: error instanceof Error ? error.name : "unknown" });
  }
}

interface SyncParts {
  readonly opts: WireOptions;
  readonly store: Store;
  readonly crypto: Crypto | null;
  readonly reopenKeys: () => Promise<Crypto | null>;
  readonly clock: Clock;
  readonly device: AppDeps["device"];
  readonly embedder: Embedder;
}

function wireSync({ opts, store, crypto, reopenKeys, clock, device, embedder }: SyncParts): DaemonSync {
  const stopping = new AbortController();
  return createDaemonSync({
    store,
    crypto,
    reopenKeys,
    clock,
    device,
    config: opts.config,
    loadConfig: () => loadConfig(opts.paths),
    endJoinPause: () => endJoinPause(opts.paths),
    connect: relayTransport(device.deviceId, device.syncGroupId, clock, stopping.signal),
    abort: () => stopping.abort(),
    indexingBacklog: () => store.vectors.backlog(embedder.fingerprint),
    log: opts.log,
  });
}

interface PruneParts {
  readonly store: Store;
  readonly clock: Clock;
  readonly deps: AppDeps;
  readonly sync: DaemonSync;
  readonly log: Logger;
}

function wirePrune({ store, clock, deps, sync, log }: PruneParts): PruneSchedule {
  const logGate = () => sync.openLogGate();
  return createPruneSchedule({
    prune: () => prune(deps, { agent: "daemon" }),
    logGate,
    retention: createRetentionService({
      logGate,
      store,
      transport: null, // the sync loop sends the deletes, between its push and its pull
      clock,
      log: ({ event, count }) => log.info(`retention: ${event}`, { count }),
    }),
    syncLoop: sync,
    store,
    timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (handle) => clearTimeout(handle as NodeJS.Timeout) },
    random: Math.random,
    wallMs: () => clock.wallMs(),
    log,
  });
}

export async function wireDaemon(opts: WireOptions): Promise<DaemonRuntime> {
  const { paths, overrides = {} } = opts;
  const device = await loadOrCreateDeviceIdentity(paths);
  // The ONNX embedder loads nothing until its first embed, so startup stays fast.
  const embedder = overrides.embedder ?? createOnnxEmbedder({ modelsDir: paths.modelsDir });
  const base =
    overrides.store ??
    (await createSqliteStore({
      path: paths.db,
      vectorIndex: { fingerprint: embedder.fingerprint, dimensions: embedder.dimensions },
    }));
  const reopenKeys = (): Promise<Crypto | null> => repairSync(paths.home, base, opts.log);
  const crypto = await reopenKeys(); // before the clock is seeded from the op log
  let onLocalWrite = (): void => undefined;
  const store = watchLocalWrites(base, device.deviceId, () => onLocalWrite());
  const seed = localSeed(await store.ops.frontier(), device.deviceId, Date.now());
  const clock = overrides.clock ?? createSystemClock({ seed });
  let openLogGate: OpenLogGate = async () => () => false; // shut until sync is wired
  const deps: AppDeps = { store, embedder, clock, device, logGate: () => openLogGate() };
  opts.log.info("daemon wired", { fingerprint: embedder.fingerprint });
  const services = createMemoryService(deps);
  const { extraction: config } = opts.config;
  const extraction =
    config !== undefined && extractionEnabled(opts.config) ? await wireExtraction({ opts, config, services, clock }) : null;
  if (extraction === null) await deleteOldJobs(paths.db, clock.wallMs(), opts.log);
  const sync = wireSync({ opts, store, crypto, reopenKeys, clock, device, embedder });
  onLocalWrite = () => sync.notifyLocalWrite();
  openLogGate = () => sync.openLogGate();
  const pruning = wirePrune({ store, clock, deps, sync, log: opts.log });
  return {
    services,
    deps,
    sync,
    pruning,
    handoff: extraction?.handoff ?? disabledHandoff,
    ...(extraction === null ? {} : { extractionStatus: extraction.status }),
    viewer: await wireViewer(clock, overrides.viewerAssets, opts.log),
    embedBacklog: () => store.vectors.backlog(embedder.fingerprint),
    memoryCounts: () => countMemories(store),
    warmUp: async () => {
      if ("warmUp" in embedder && typeof embedder.warmUp === "function") await embedder.warmUp();
    },
    close: async () => {
      await pruning.stop();
      await sync.stop();
      await extraction?.stop();
      await store.close();
    },
  };
}
