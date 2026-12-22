import { spawn } from "node:child_process";
import { open, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { FactaPaths } from "../home/paths.ts";
import { readToken } from "../home/token.ts";
import { connectDaemon, DaemonCallError, type DaemonClient } from "../ipc/client.ts";
import { FACTA_VERSION } from "../ipc/version.ts";

/*
 * Starting the daemon on demand (docs/design.md#daemon). Only the MCP shim autostarts: hooks never
 * do. The spawn lock only avoids redundant spawns; the daemon's own lock keeps a single instance.
 */

export const AUTOSTART_TIMEOUT_MS = 5_000;
export const AUTOSTART_POLL_MS = 100;
export const SPAWN_LOCK_STALE_MS = 10_000;

const SPAWN_LOCK_FILE = "daemon.spawn.lock";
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
    super("Facta is not set up on this machine. Run `npx @qvan-studio/facta init`.");
    this.name = "SetupRequiredError";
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
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Creates the lock exclusively. A lock younger than SPAWN_LOCK_STALE_MS belongs to a live shim. */
async function acquireSpawnLock(path: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await (await open(path, "wx", 0o600)).close();
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const info = await stat(path).catch(() => null);
    if (info !== null && Date.now() - info.mtimeMs < SPAWN_LOCK_STALE_MS) return false;
    await unlink(path).catch(() => undefined);
  }
  return false;
}

/** Connects, starting the daemon first when nothing is listening. */
export async function ensureDaemon(opts: EnsureDaemonOptions): Promise<DaemonClient> {
  const { paths, connect } = opts;
  const timeoutMs = opts.timeoutMs ?? AUTOSTART_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? AUTOSTART_POLL_MS;
  const sleep = opts.sleep ?? realSleep;
  const now = opts.now ?? Date.now;
  const deadline = now() + timeoutMs;
  try {
    return await connect();
  } catch (error) {
    // A protocol mismatch, a missing token or any other failure: a second daemon would not help.
    if (!isUnreachable(error)) throw error;
  }

  const lockPath = join(paths.home, SPAWN_LOCK_FILE);
  let holdsLock = false;
  try {
    if (!((await opts.startService?.()) ?? false)) {
      holdsLock = await acquireSpawnLock(lockPath);
      if (holdsLock) (opts.spawnDaemon ?? (() => spawnDetachedDaemon(paths)))();
    }
    while (now() < deadline) {
      await sleep(pollMs);
      try {
        return await connect();
      } catch (error) {
        if (error instanceof DaemonCallError || error instanceof SetupRequiredError || !(error instanceof Error)) throw error;
      }
    }
    throw new DaemonUnavailableError(paths.daemonLog);
  } finally {
    if (holdsLock) await unlink(lockPath).catch(() => undefined);
  }
}

/**
 * The daemon's environment. It runs with its home as working directory, so a relative FACTA_HOME
 * must be resolved here: `.facta` would otherwise become `.facta/.facta`. An unset FACTA_HOME stays
 * unset, because the Windows pipe name depends on whether it is set.
 */
export function daemonEnv(paths: FactaPaths, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return env.FACTA_HOME === undefined || env.FACTA_HOME === "" ? env : { ...env, FACTA_HOME: paths.home };
}

/**
 * Starts `facta daemon` in its own session so the signals an agent tool sends to the shim do not
 * reach it. On Windows the tool ends the shim's whole process tree, so `daemon --detach` does a
 * second spawn and exits, leaving the daemon outside that tree.
 */
export function spawnDetachedDaemon(paths: FactaPaths): void {
  const entry = process.argv[1];
  if (entry === undefined) throw new Error("Cannot find the facta entry point to start the daemon");
  const windows = process.platform === "win32";
  const child = spawn(process.execPath, windows ? [entry, "daemon", "--detach"] : [entry, "daemon"], {
    detached: true,
    stdio: "ignore",
    cwd: paths.home,
    env: daemonEnv(paths, process.env),
    windowsHide: true,
  });
  child.on("error", () => undefined); // a failed spawn shows up as the daemon never answering
  child.unref();
}
