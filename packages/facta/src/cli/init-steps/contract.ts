import type { FactaPaths } from "../../home/paths.ts";
import type { Exec } from "../exec.ts";
import type { PhraseDraft, Prompt } from "../prompts/recovery-phrase.ts";
import type { ServiceManager } from "../service/types.ts";

/*
 * What an init step is, and everything it may touch. All plans run first, then one prompt, then the
 * applies in step order. #29 and #33 add steps against this.
 */

export type StepPlan =
  | { readonly state: "present"; readonly detail: string; readonly notes?: readonly string[] }
  | { readonly state: "change"; readonly detail: string; readonly notes?: readonly string[] }
  | SkippedPlan;

export type SkippedPlan = { readonly state: "skipped"; readonly detail: string; readonly manual: string; readonly notes?: readonly string[] };

export interface InitStep {
  readonly name: string;
  /** Read-only, and works before the earlier steps have run: there may be no home yet. */
  plan(ctx: InitContext): Promise<StepPlan>;
  /** Called only when `plan` said "change". Returns a plan when it found it had to skip after all. */
  apply(ctx: InitContext): Promise<void | SkippedPlan>;
}

export interface InitContext {
  readonly paths: FactaPaths;
  readonly env: NodeJS.ProcessEnv;
  readonly userHome: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly nodeVersion: string;
  /** The Node that launchers and agent settings run. */
  readonly nodePath: string;
  /** The Node binary to copy into a new version as Facta's own, or null. */
  readonly nodeCopyFrom: string | null;
  /** The script that is running `init` (argv[1]). */
  readonly entryPath: string;
  /** The entry of the installed copy, through `current`. */
  readonly factaEntry: string;
  /** The version of the running package. */
  readonly version: string;
  readonly exec: Exec;
  readonly model: {
    check(): Promise<"ok" | "missing">;
    ensure(onProgress?: (event: { file: string; receivedBytes: number; totalBytes: number }) => void): Promise<void>;
  };
  readonly daemon: {
    /**
     * Null when none is listening. Never starts one. A daemon too busy to answer counts as the version
     * in `daemon.json`; otherwise, and for one that refuses, throws `DaemonRefusedError`.
     */
    version(): Promise<string | null>;
    shutdown(): Promise<void>;
  };
  /** The user service of this home; null on a platform without a service manager. */
  readonly service: ServiceManager | null;
  /** False when this run sets up no service. An installed one is still restarted. */
  readonly installService: boolean;
  /** `--no-service`: a definition of this home that is not loaded is removed. */
  readonly noService: boolean;
  /** How long a started or restarted daemon has to report its version. */
  readonly startTimeoutMs: number;
  /** Questions and output of the recovery-phrase step. */
  readonly prompt: Prompt;
  /** The sync keys of this home (#29). */
  readonly sync: SyncSetup;
  /** Set only by `--relay`. */
  readonly relay?: RelaySetup;
  /** A line of output about the step that is running. */
  readonly print: (line: string) => void;
  /** Overwrites a progress line, "" erases it; null without a terminal. */
  readonly progress: ((text: string) => void) | null;
}

/** The relay named by `facta init --relay`. */
export interface RelaySetup {
  /** Its origin, already validated. */
  readonly url: string;
  /**
   * From the key file and the stored relay origin. `unregistered`: no relay has this device's sync
   * group yet. `unverified`: one does, registered before its origin was stored. Throws when the
   * group is registered on another relay than `url`.
   */
  state(): Promise<"no-keys" | "unregistered" | "unverified" | "registered">;
  /** For `unverified`: asks this relay, in this process, and stores it as the origin. */
  verify(): Promise<void>;
  /** Through the daemon when one runs, else in this process. */
  register(): Promise<void>;
  /** Asks a running daemon for a cycle. */
  requestSync(): Promise<"done" | "no-daemon">;
}

export interface SyncSetup {
  /**
   * Changes no key and appends no op (once the keys exist it may open the database).
   * `needs-repair`: the keys exist but the Store lacks the first ops.
   */
  status(): Promise<"none" | "ready" | "needs-repair">;
  /** True when it appended ops again. */
  repair(): Promise<boolean>;
  /** Drafts a new identity; nothing is stored unless `use` commits it. */
  draft<T>(use: (draft: PhraseDraft) => Promise<T>): Promise<T>;
  /** Whether the key file holds the recovery keys of this phrase; throws when it cannot be read. */
  holds(phrase: string): Promise<boolean>;
}

/**
 * A step could not do its work but the others can: an agent tool that cannot be set up, or an old
 * daemon that does not stop. The other steps still run, and `init` exits 1.
 */
export class StepFailure extends Error {
  /** What the user can do by hand. */
  readonly manual: string;
  constructor(message: string, manual: string) {
    super(message);
    this.name = "StepFailure";
    this.manual = manual;
  }
}

/** A daemon is listening but will not talk to this version. It is never killed by pid. */
export class DaemonRefusedError extends Error {
  readonly pid: number | null;
  constructor(pid: number | null) {
    super("The running Facta daemon did not answer");
    this.name = "DaemonRefusedError";
    this.pid = pid;
  }
}
