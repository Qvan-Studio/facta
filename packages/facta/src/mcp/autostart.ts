import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { withoutCreateToken } from "../home/create-token.ts";
import { SPAWN_LOCK_FILE } from "../home/data-files.ts";
import { installedEntry, installedNode } from "../home/install-paths.ts";
import { npxCommand } from "../home/npx-command.ts";
import type { FactaPaths } from "../home/paths.ts";
import { readToken } from "../home/token.ts";
import { connectDaemon, DaemonCallError, DaemonConnectionClosedError, type DaemonClient } from "../ipc/client.ts";
import { FACTA_VERSION } from "../ipc/version.ts";

/*
 * Starting the daemon on demand (docs/design.md#daemon). Only the MCP shim autostarts: hooks never
 * do. The spawn lock only avoids redundant spawns; the daemon's own lock keeps a single instance.
 */

export const AUTOSTART_TIMEOUT_MS = 5_000;
export const AUTOSTART_POLL_MS = 100;
export const SPAWN_LOCK_STALE_MS = 10_000;
/** How long after a start that may have lost the daemon lock to a stopping daemon the next one is due. */
export const RESPAWN_MS = 1_000;

const UNREACHABLE_CODES = ["ENOENT", "ECONNREFUSED", "ECONNRESET", "EPIPE"] as const;
const UNREACHABLE_PATTERN = new RegExp(`\\((${UNREACHABLE_CODES.join("|")})\\)`);
const MAX_CAUSE_DEPTH = 4;

/** The daemon did not come up in time. The message names the log, the first place to look. */
export class DaemonUnavailableError extends Error {
  readonly logPath: string;
  constructor(logPath: string) {
    super(
      `The Facta daemon did not start within ${AUTOSTART_TIMEOUT_MS / 1000} seconds. Its log is at ${logPath}. ` +
        "Run `facta daemon` in a terminal to see the error, or run `facta status`.",
    );
    this.name = "DaemonUnavailableError";
    this.logPath = logPath;
  }
}

/** There is no token file: `init` has not run on this machine. */
export class SetupRequiredError extends Error {
  constructor() {
    super(`Facta is not set up on this machine. Run \`${npxCommand("init")}\`.`);
    this.name = "SetupRequiredError";
  }
}

/** The shim is stopping, so `ensureDaemon` gave up. */
export class ShimStoppedError extends Error {
  constructor() {
    super("The facta shim is stopping.");
    this.name = "ShimStoppedError";
  }
}

/**
 * True when the failure means "no daemon is listening": a connect failure with ENOENT,
 * ECONNREFUSED, ECONNRESET or EPIPE. The IPC client reports the errno inside its
 * DaemonConnectionError message, e.g. "Cannot connect to the Facta daemon (ENOENT)"; a raw errno
 * error, or one in `cause`, counts too.
 */
export function isUnreachable(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error) || error instanceof DaemonCallError) return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code === "string" && (UNREACHABLE_CODES as readonly string[]).includes(code)) return true;
  if (error.name === "DaemonConnectionError" && UNREACHABLE_PATTERN.test(error.message)) return true;
  return depth < MAX_CAUSE_DEPTH && isUnreachable(error.cause, depth + 1);
}

/** One connection attempt with the token from the home; no token means Facta was never set up. */
export async function connectToDaemon(paths: FactaPaths): Promise<DaemonClient> {
  const token = await readToken(paths);
  if (token === null) throw new SetupRequiredError();
  return connectDaemon({ socketPath: paths.socket, token, client: { name: "facta-mcp", version: FACTA_VERSION } });
}

export interface EnsureDaemonOptions {
  paths: FactaPaths;
  connect: () => Promise<DaemonClient>;
  spawnDaemon?: () => void;
  /** A service manager that can start the daemon (#27). Resolves true when it did. */
  startService?: () => Promise<boolean>;
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Aborts when the shim is stopping: the spawn lock is removed, and nothing more is started or waited for. */
  signal?: AbortSignal;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function removeSpawnLock(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone, or it will expire.
  }
}

/** Creates the lock exclusively. A lock younger than SPAWN_LOCK_STALE_MS belongs to a live shim. */
function acquireSpawnLock(path: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      closeSync(openSync(path, "wx", 0o600));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    try {
      if (Date.now() - statSync(path).mtimeMs < SPAWN_LOCK_STALE_MS) return false;
    } catch {
      // Removed in the meantime: try again.
    }
    removeSpawnLock(path);
  }
  return false;
}

/**
 * Takes the spawn lock if it is free and returns its release, which an abort also calls: the shim
 * exits right after, before any `finally`. Everything here is synchronous, so the exit cannot fall
 * between creating the file and listening for the abort.
 */
function holdSpawnLock(path: string, signal: AbortSignal | undefined): (() => void) | null {
  if (!acquireSpawnLock(path)) return null;
  let held = true;
  const release = (): void => {
    signal?.removeEventListener("abort", release);
    if (held) removeSpawnLock(path);
    held = false;
  };
  signal?.addEventListener("abort", release, { once: true });
  return release;
}

function assertRunning(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new ShimStoppedError();
}

/** One poll sleep, which an abort ends at once. */
async function pause(ms: number, sleep: (ms: number) => Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  assertRunning(signal);
  let stop = (): void => undefined;
  const stopped = new Promise<void>((_, reject) => (stop = () => reject(new ShimStoppedError())));
  signal?.addEventListener("abort", stop, { once: true });
  try {
    await Promise.race([sleep(ms), stopped]);
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

interface FirstPhase {
  connect: () => Promise<DaemonClient>;
  deadline: number;
  pollMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  logPath: string;
  signal: AbortSignal | undefined;
}

/**
 * The client, or null when nothing is listening. A connection that closes during the handshake means
 * the daemon is stopping and may still hold its lock, so this waits instead of starting a second one.
 */
async function connectOrFindNothing({ connect, deadline, pollMs, sleep, now, logPath, signal }: FirstPhase): Promise<DaemonClient | null> {
  for (;;) {
    try {
      return await connect();
    } catch (error) {
      if (isUnreachable(error)) return null;
      // A protocol mismatch, a missing token or any other failure: a second daemon would not help.
      if (!(error instanceof DaemonConnectionClosedError)) throw error;
    }
    if (now() >= deadline) throw new DaemonUnavailableError(logPath);
    await pause(pollMs, sleep, signal);
  }
}

interface StartPhase extends FirstPhase {
  /** `paths.daemonInfo`. */
  infoPath: string;
  /** Null when another shim or the service manager starts the daemon. */
  spawnDaemon: (() => void) | null;
}

/** Starts the daemon, if this shim is to, and polls until it answers. */
async function startAndPoll(phase: StartPhase): Promise<DaemonClient> {
  const { connect, deadline, pollMs, sleep, now, logPath, signal, infoPath, spawnDaemon } = phase;
  /**
   * Returns when the next start is due, or null. A stopping daemon removes daemon.json just before it
   * releases its lock (createShutdown), so without the file this daemon gets the lock and one start is enough.
   */
  const start = (): number | null => {
    if (spawnDaemon === null) return null;
    const lockMayBeHeld = existsSync(infoPath);
    spawnDaemon();
    return lockMayBeHeld ? now() + RESPAWN_MS : null;
  };
  let nextStartAt = start();
  while (now() < deadline) {
    await pause(pollMs, sleep, signal);
    try {
      return await connect();
    } catch (error) {
      if (error instanceof DaemonCallError || error instanceof SetupRequiredError || !(error instanceof Error)) throw error;
    }
    if (nextStartAt !== null && now() >= nextStartAt && now() < deadline) {
      assertRunning(signal);
      nextStartAt = start();
    }
  }
  throw new DaemonUnavailableError(logPath);
}

/** Connects, starting the daemon first when nothing is listening. */
export async function ensureDaemon(opts: EnsureDaemonOptions): Promise<DaemonClient> {
  const { paths, connect } = opts;
  const timeoutMs = opts.timeoutMs ?? AUTOSTART_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? AUTOSTART_POLL_MS;
  const sleep = opts.sleep ?? realSleep;
  const now = opts.now ?? Date.now;
  const phase: FirstPhase = { connect, deadline: now() + timeoutMs, pollMs, sleep, now, logPath: paths.daemonLog, signal: opts.signal };
  const client = await connectOrFindNothing(phase);
  if (client !== null) return client;

  const lockPath = join(paths.home, SPAWN_LOCK_FILE);
  let releaseLock: (() => void) | null = null;
  try {
    assertRunning(opts.signal);
    if (!((await opts.startService?.()) ?? false)) {
      assertRunning(opts.signal);
      releaseLock = holdSpawnLock(lockPath, opts.signal);
    }
    const spawnDaemon = releaseLock === null ? null : (opts.spawnDaemon ?? (() => spawnDetachedDaemon(paths)));
    return await startAndPoll({ ...phase, infoPath: paths.daemonInfo, spawnDaemon });
  } finally {
    releaseLock?.();
  }
}

/**
 * The daemon's environment, which always names the shim's home. It runs with that home as working
 * directory, so a relative FACTA_HOME must be resolved (`.facta` would become `.facta/.facta`), and
 * an unset one would let the installed copy take another home from its install.json. The shim has
 * the environment of the agent that started it, so the relay's create token is left out.
 */
export function daemonEnv(paths: FactaPaths, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...withoutCreateToken(env), FACTA_HOME: paths.home };
}

/**
 * Starts `facta daemon` in its own session so the signals an agent tool sends to the shim do not
 * reach it. On Windows the tool ends the shim's whole process tree, so `daemon --detach` does a
 * second spawn and exits, leaving the daemon outside that tree.
 */
export function spawnDetachedDaemon(paths: FactaPaths): void {
  // The installed copy outlives the npx cache this shim may be running from.
  const entry = installedEntry(paths.home) ?? process.argv[1];
  if (entry === undefined) throw new Error("Cannot find the facta entry point to start the daemon");
  const windows = process.platform === "win32";
  // Through `current`: this process's execPath is inside one version, which a later upgrade prunes.
  const node = installedNode(paths.home) ?? process.execPath;
  const child = spawn(node, windows ? [entry, "daemon", "--detach"] : [entry, "daemon"], {
    detached: true,
    stdio: "ignore",
    cwd: paths.home,
    env: daemonEnv(paths, process.env),
    windowsHide: true,
  });
  child.on("error", () => undefined); // a failed spawn shows up as the daemon never answering
  child.unref();
}
