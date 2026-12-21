import { createHash } from "node:crypto";
import { homedir, userInfo } from "node:os";
import path from "node:path";

export interface FactaPaths {
  home: string; // $FACTA_HOME or ~/.facta
  db: string; // facta.db
  token: string; // token (0600)
  socket: string; // Unix: <home>/daemon.sock; Windows: \\.\pipe\facta-<user>[-<hash>]
  lock: string; // daemon.lock
  daemonInfo: string; // daemon.json
  config: string; // config.json
  keysDir: string; // keys/ (0700)
  deviceKeys: string; // keys/device.json (0600)
  logsDir: string; // logs/ (0700)
  daemonLog: string; // logs/daemon.log
  modelsDir: string; // models/
}

/** macOS limit for a Unix socket path; Linux allows 107. */
export const MAX_SOCKET_PATH_BYTES = 103;
const PIPE_PREFIX = "\\\\.\\pipe\\facta-";
const PIPE_HASH_CHARS = 12;

/** Every character outside [A-Za-z0-9._-] becomes "_". */
export function sanitizePipeUser(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_");
}

function currentUser(env: NodeJS.ProcessEnv): string {
  try {
    return userInfo().username;
  } catch {
    return env.USERNAME ?? env.USER ?? "user";
  }
}

function pipeName(home: string, usesFactaHome: boolean, env: NodeJS.ProcessEnv): string {
  const base = `${PIPE_PREFIX}${sanitizePipeUser(currentUser(env))}`;
  if (!usesFactaHome) return base;
  return `${base}-${createHash("sha256").update(home).digest("hex").slice(0, PIPE_HASH_CHARS)}`;
}

/**
 * The one place that resolves the home: FACTA_HOME if set, else ~/.facta. (#26 later inserts the
 * `factaHome` of the installed version's install.json between the two.) `platform` picks the path
 * flavour, so Windows naming is testable on any machine.
 */
export function factaPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): FactaPaths {
  const p = platform === "win32" ? path.win32 : path.posix;
  const factaHome = env.FACTA_HOME;
  const usesFactaHome = factaHome !== undefined && factaHome !== "";
  const userHome = (platform === "win32" ? env.USERPROFILE : env.HOME) ?? homedir();
  const home = p.resolve(usesFactaHome ? factaHome : p.join(userHome, ".facta"));
  const keysDir = p.join(home, "keys");
  const logsDir = p.join(home, "logs");
  const socket = platform === "win32" ? pipeName(home, usesFactaHome, env) : p.join(home, "daemon.sock");
  const socketBytes = Buffer.byteLength(socket);
  if (platform !== "win32" && socketBytes > MAX_SOCKET_PATH_BYTES) {
    throw new Error(
      `FACTA_HOME is too long for a Unix socket path (${socketBytes} bytes, max ${MAX_SOCKET_PATH_BYTES})`,
    );
  }
  return {
    home,
    db: p.join(home, "facta.db"),
    token: p.join(home, "token"),
    socket,
    lock: p.join(home, "daemon.lock"),
    daemonInfo: p.join(home, "daemon.json"),
    config: p.join(home, "config.json"),
    keysDir,
    deviceKeys: p.join(keysDir, "device.json"),
    logsDir,
    daemonLog: p.join(logsDir, "daemon.log"),
    modelsDir: p.join(home, "models"),
  };
}
