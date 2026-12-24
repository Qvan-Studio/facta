import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeEmbedder } from "../../src/adapters/embedder-fake/fake-embedder.ts";
import { createMemoryStore } from "../../src/adapters/memory/index.ts";
import type { AppDeps, MemoryService } from "../../src/app/index.ts";
import { startDaemon, type Listener, type ListenerFactory, type RunningDaemon } from "../../src/daemon/daemon.ts";
import type { TranscriptHandoff } from "../../src/daemon/extraction-handoff.ts";
import { createHttpListener } from "../../src/daemon/http/server.ts";
import type { Logger } from "../../src/daemon/log.ts";
import { acquireDaemonLock, wireDaemon, type ProcessLock } from "../../src/daemon/wire.ts";
import { FactaConfigSchema, type FactaConfig } from "../../src/home/config.ts";
import { factaPaths, type FactaPaths } from "../../src/home/paths.ts";
import { ensurePrivateDir } from "../../src/home/secure-fs.ts";
import { ensureToken } from "../../src/home/token.ts";
import { FACTA_VERSION } from "../../src/ipc/version.ts";
import type { ViewerAssets } from "../../src/viewer/assets.ts";
import { FakeClock } from "../support/fake-clock.ts";

export interface TestDaemon {
  home: string;
  paths: FactaPaths;
  token: string;
  socketPath: string;
  httpPort: number | null;
  services: MemoryService;
  /** The in-memory store and fakes behind the services, for assertions on what was written. */
  deps: AppDeps;
  /** The running daemon, for tests that need `closed` or `stop(reason)` directly. */
  daemon: RunningDaemon;
  stop(): Promise<void>;
}

export interface StartTestDaemonOptions {
  home?: string; // reuse a home (lock and restart tests); it is not removed by stop()
  protocolVersion?: string;
  services?: Partial<MemoryService>; // override single services (slow or failing fakes)
  config?: Partial<FactaConfig>;
  handoff?: TranscriptHandoff; // default: the disabled one wire.ts sets
  viewerAssets?: ViewerAssets; // default: none (tests run from source, where nothing is built)
  log?: Logger; // capture what the daemon logs; default is silent
  /** Replaces process.exit for the hard shutdown deadline. */
  exit?: (code: number) => void;
  /** Watches the daemon lock the daemon is given (shutdown order tests). */
  wrapLock?: (lock: ProcessLock) => ProcessLock;
  /** Started after the HTTP listener, so before daemon.json is written (startup timing tests). */
  extraListeners?: Array<Listener | ListenerFactory>;
}

const START_WALL_MS = Date.UTC(2026, 0, 1);

const silent: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silent,
};

/**
 * The real lock, the real socket and HTTP servers and the real handlers, over the in-memory store, the
 * fake embedder and a deterministic clock. Short homes keep the socket path under the macOS
 * 103-byte limit. A home it created is always removed, also when startup fails.
 */
export async function startTestDaemon(opts: StartTestDaemonOptions = {}): Promise<TestDaemon> {
  const ownsHome = opts.home === undefined;
  const home = opts.home ?? (await mkdtemp(join(tmpdir(), "f-")));
  const cleanup = async (): Promise<void> => {
    if (ownsHome) await rm(home, { recursive: true, force: true });
  };
  let lock: ReturnType<typeof acquireDaemonLock> | undefined;
  try {
    const paths = factaPaths({ FACTA_HOME: home });
    await ensurePrivateDir(paths.home);
    lock = acquireDaemonLock(paths.lock);
    const token = await ensureToken(paths);
    const config = FactaConfigSchema.parse({ ...opts.config });
    const wired = await wireDaemon({
      paths,
      config,
      log: opts.log ?? silent,
      overrides: { store: createMemoryStore(), embedder: createFakeEmbedder(), clock: new FakeClock(START_WALL_MS), viewerAssets: opts.viewerAssets ?? new Map(), userHome: home },
    });
    const runtime = {
      ...wired,
      services: { ...wired.services, ...opts.services },
      handoff: opts.handoff ?? wired.handoff,
    };
    const daemon = await startDaemon(
      {
        paths,
        config,
        runtime,
        lock: opts.wrapLock?.(lock) ?? lock,
        token,
        log: opts.log ?? silent,
        daemonVersion: FACTA_VERSION,
        ...(opts.protocolVersion === undefined ? {} : { protocolVersion: opts.protocolVersion }),
        ...(opts.exit === undefined ? {} : { exit: opts.exit }),
      },
      [createHttpListener, ...(opts.extraListeners ?? [])],
    );
    return {
      home,
      paths,
      token,
      socketPath: daemon.socketPath,
      httpPort: daemon.httpPort,
      services: runtime.services,
      deps: wired.deps,
      daemon,
      stop: async () => {
        await daemon.stop("test");
        await cleanup();
      },
    };
  } catch (error) {
    lock?.release();
    await cleanup();
    throw error;
  }
}
