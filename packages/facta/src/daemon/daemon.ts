import type { FactaConfig } from "../home/config.ts";
import { removeDaemonInfo, writeDaemonInfo } from "../home/daemon-info.ts";
import type { FactaPaths } from "../home/paths.ts";
import { IPC_PROTOCOL_VERSION } from "../ipc/version.ts";
import { startEmbedWorker, type EmbedWorker } from "./embed-worker.ts";
import { buildMethodHandlers } from "./ipc/handlers.ts";
import { createIpcServer } from "./ipc/server.ts";
import { SHUTDOWN_GRACE_MS, SHUTDOWN_HARD_MS } from "./limits.ts";
import type { Listener, ListenerEnv, ListenerFactory } from "./listener.ts";
import type { Logger } from "./log.ts";
import { resolveRequestScopes } from "./scope-context.ts";
import type { DaemonRuntime, ProcessLock } from "./wire.ts";

export type { Listener, ListenerEnv, ListenerFactory } from "./listener.ts";

export interface StartDaemonOptions {
  paths: FactaPaths;
  config: FactaConfig;
  runtime: DaemonRuntime;
  lock: ProcessLock;
  log: Logger;
  daemonVersion: string;
  protocolVersion?: string; // tests only; default IPC_PROTOCOL_VERSION
  token: string;
  /** Replaces `process.exit` for the hard shutdown deadline (tests). */
  exit?: (code: number) => void;
}

export interface RunningDaemon {
  socketPath: string;
  httpPort: number | null;
  stop(reason: string): Promise<void>; // idempotent
  closed: Promise<void>;
}

function errName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/** Runs `step`; a failure is logged (name only) so the remaining shutdown steps still run. */
async function attempt(log: Logger, msg: string, step: () => unknown): Promise<void> {
  try {
    await step();
  } catch (error) {
    log.error(msg, { errName: errName(error) });
  }
}

/** The embed worker's batch function: `remaining` is 0 when nothing was embedded, so a row the store keeps refusing cannot spin. */
function embedRunner(runtime: DaemonRuntime): (limit: number) => Promise<{ embedded: number; remaining: number }> {
  return async (limit) => {
    const { embedded, backlog } = await runtime.services.embedPending({ limit });
    return { embedded, remaining: embedded > 0 ? backlog : 0 };
  };
}

interface Shutdown {
  stop(reason: string): Promise<void>;
  closed: Promise<void>;
}

interface ShutdownParts {
  paths: FactaPaths;
  runtime: DaemonRuntime;
  lock: ProcessLock;
  log: Logger;
  embedWorker: EmbedWorker;
  /** The listeners that started, in start order; read when `stop` runs. */
  started: readonly Listener[];
  exit: (code: number) => void;
}

/**
 * The ordered, idempotent stop: listeners, embed worker, store, daemon.json, lock, with a hard deadline.
 * The MCP shim relies on "daemon.json, then lock": without the file it takes the lock to be free.
 */
function createShutdown(parts: ShutdownParts): Shutdown {
  const { paths, runtime, lock, log, embedWorker, started, exit } = parts;
  let stopping: Promise<void> | undefined;
  let finish: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => (finish = resolve));

  async function run(reason: string): Promise<void> {
    log.info("daemon stopping", { reason });
    const hard = setTimeout(() => exit(1), SHUTDOWN_HARD_MS);
    hard.unref();
    // New requests get -32005 from the moment a listener starts stopping.
    await Promise.all(
      [...started].reverse().map((listener) => attempt(log, "listener stop failed", () => listener.stop(SHUTDOWN_GRACE_MS))),
    );
    await attempt(log, "embed worker stop failed", () => embedWorker.stop());
    await attempt(log, "store close failed", () => runtime.close());
    await attempt(log, "daemon info removal failed", () => removeDaemonInfo(paths));
    await attempt(log, "lock release failed", () => lock.release());
    clearTimeout(hard);
    log.info("daemon stopped");
    finish();
  }

  return {
    stop(reason) {
      stopping ??= run(reason);
      return stopping;
    },
    closed,
  };
}

/** Starts the listeners in order, recording each in `started`; returns the HTTP port if one listener has it. */
async function startListeners(listeners: readonly Listener[], started: Listener[]): Promise<number | null> {
  let httpPort: number | null = null;
  for (const listener of listeners) {
    const { httpPort: port } = await listener.start();
    started.push(listener);
    if (port !== undefined) httpPort = port;
  }
  return httpPort;
}

export async function startDaemon(opts: StartDaemonOptions, extraListeners: Array<Listener | ListenerFactory> = []): Promise<RunningDaemon> {
  const { paths, runtime, log, daemonVersion } = opts;
  const protocolVersion = opts.protocolVersion ?? IPC_PROTOCOL_VERSION;
  const startedAt = new Date().toISOString();
  let httpPort: number | null = null;
  const started: Listener[] = [];
  const embedWorker = startEmbedWorker(embedRunner(runtime), log);
  const shutdown = createShutdown({
    paths,
    runtime,
    lock: opts.lock,
    log,
    embedWorker,
    started,
    exit: opts.exit ?? ((code: number) => process.exit(code)),
  });

  // Resolves once daemon.json is written; it stays pending when startup fails.
  let markStarted: () => void = () => undefined;
  const startup = new Promise<void>((resolve) => (markStarted = resolve));

  const handlers = buildMethodHandlers({
    services: runtime.services,
    embedWorker,
    status: async () => ({
      pid: process.pid,
      daemonVersion,
      protocolVersion,
      httpPort,
      startedAt,
      embedBacklog: await runtime.embedBacklog(),
      deviceId: runtime.deps.device.deviceId,
      memories: await runtime.memoryCounts(),
      ...(runtime.extractionStatus === undefined ? {} : { extraction: await runtime.extractionStatus() }),
    }),
    sync: runtime.sync,
    viewerLaunch: async () => {
      await startup; // the port is known only once the HTTP server listens
      if (httpPort === null) throw new Error("no HTTP listener");
      return runtime.viewer.launch(httpPort);
    },
    // Deferred, so the `daemon.shutdown` response is written before the connections close, and held until
    // startup is done: a shutdown that ran during it would leave the later listeners and daemon.json behind.
    requestShutdown: () => void setImmediate(() => void startup.then(() => shutdown.stop("daemon.shutdown"))),
  });
  const ipc = createIpcServer({ paths, token: opts.token, handlers, log, daemonVersion, protocolVersion });

  const env: ListenerEnv = {
    services: runtime.services,
    resolveRequestScopes,
    config: opts.config,
    log,
    embedWorker,
    runtime,
    daemonVersion,
    protocolVersion,
    paths,
    token: opts.token,
  };
  const extras = extraListeners.map((entry) => (typeof entry === "function" ? entry(env) : entry));
  try {
    httpPort = await startListeners([ipc, ...extras], started);
    await writeDaemonInfo(paths, {
      pid: process.pid,
      httpPort,
      protocolVersion,
      daemonVersion,
      socketPath: paths.socket,
      startedAt,
    });
    markStarted();
    runtime.sync.start(() => embedWorker.kick());
    runtime.pruning.start();
  } catch (error) {
    await Promise.all(started.map((listener) => attempt(log, "listener stop failed", () => listener.stop(0))));
    await attempt(log, "embed worker stop failed", () => embedWorker.stop());
    throw error;
  }
  log.info("daemon listening", { httpPort });
  return { socketPath: paths.socket, httpPort, stop: shutdown.stop, closed: shutdown.closed };
}
