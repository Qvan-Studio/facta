import type { Exec } from "../exec.ts";

/*
 * The user service that runs the daemon (docs/design.md#daemon): one per user, under a fixed label,
 * and it belongs to one Facta home.
 */

export interface ServiceSpec {
  readonly label: string;
  /** Absolute path. */
  readonly program: string;
  readonly args: readonly string[];
  /** `FACTA_HOME`. */
  readonly env: Readonly<Record<string, string>>;
  readonly logDir: string;
}

export type ServiceState = "running" | "stopped" | "not-installed" | "unavailable";

export type ServiceKind = "launchd" | "systemd" | "schtasks";

/** Why this home cannot have the service. `home` is null when the other one cannot be named. */
export type ServiceBlocker = { readonly kind: "unavailable" } | { readonly kind: "foreign"; readonly home: string | null };

/**
 * This home's definition: there is none, the manager does not have its job, it does, or it cannot be
 * asked. A Windows task of this home counts as loaded without its file.
 */
export type Registration = "none" | "idle" | "loaded" | "unreachable";

export interface ServiceManager {
  readonly kind: ServiceKind;
  definitionPath(): string;
  /** What a user types to remove the service, whoever it belongs to. */
  removeCommand(): string;
  /** Null when `install` may go on. Changes nothing. */
  blocker(): Promise<ServiceBlocker | null>;
  /** The definition on disk is the one `install` would write. Runs no command. */
  isCurrent(spec: ServiceSpec): Promise<boolean>;
  /**
   * Writes and registers; does nothing for a definition that is in place. `started`: it also started the service.
   * When a registering command fails, the file is as before (or gone), so the next call registers again.
   */
  install(spec: ServiceSpec): Promise<{ changed: boolean; started: boolean }>;
  start(): Promise<void>;
  restart(): Promise<void>;
  stop(): Promise<void>;
  /** Removes this home's definition, for `uninstall` and `init --no-service`. */
  uninstall(): Promise<void>;
  /** Runs no command when this home has no definition, except on Windows, where the task can outlive it. */
  registration(): Promise<Registration>;
  /** Runs no command when this home has no definition. "running" also needs the daemon to answer. */
  state(): Promise<ServiceState>;
}

export interface ServiceFs {
  /** The file as text (UTF-8, or UTF-16LE by its byte order mark), or null when there is none. */
  read(path: string): Promise<string | null>;
  /** Creates the directories above it. */
  write(path: string, content: string | Uint8Array): Promise<void>;
  mkdir(path: string): Promise<void>;
  remove(path: string): Promise<void>;
}

export interface ServiceDeps {
  readonly exec: Exec;
  readonly fs: ServiceFs;
  readonly user: { readonly uid: number; readonly username: string; readonly domain: string };
  readonly daemon: {
    /** A daemon of this home answers. */
    answers(): Promise<boolean>;
    /** `daemon.shutdown`, then the exit of the pid in `daemon.json`. Returns at once when none runs. */
    shutdownAndWait(timeoutMs: number): Promise<void>;
  };
  /** The Facta home the service is for. */
  readonly home: string;
  readonly userHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sleep: (ms: number) => Promise<void>;
}

export class ServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServiceError";
  }
}

/** The manager will not let this account have the service. Nothing was registered. */
export class ServiceRefusedError extends ServiceError {
  constructor(message: string) {
    super(message);
    this.name = "ServiceRefusedError";
  }
}
