import type { MemoryService } from "../app/index.ts";
import type { FactaConfig } from "../home/config.ts";
import type { FactaPaths } from "../home/paths.ts";
import type { EmbedWorker } from "./embed-worker.ts";
import type { Logger } from "./log.ts";
import type { resolveRequestScopes } from "./scope-context.ts";
import type { DaemonRuntime } from "./wire.ts";

/** A server the daemon starts and stops: the socket server and the HTTP server. */
export interface Listener {
  start(): Promise<{ httpPort?: number }>;
  /** Stop accepting and wait up to `graceMs` for in-flight work. */
  stop(graceMs: number): Promise<void>;
}

/** What `startDaemon` hands a listener factory: the pieces it builds internally (the embed worker). */
export interface ListenerEnv {
  readonly services: MemoryService;
  readonly resolveRequestScopes: typeof resolveRequestScopes;
  readonly config: FactaConfig;
  readonly log: Logger;
  readonly embedWorker: Pick<EmbedWorker, "kick">;
  readonly runtime: DaemonRuntime;
  readonly daemonVersion: string;
  readonly protocolVersion: string;
  readonly paths: FactaPaths;
  readonly token: string;
}

export type ListenerFactory = (env: ListenerEnv) => Listener;
