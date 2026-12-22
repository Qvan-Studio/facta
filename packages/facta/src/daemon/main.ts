import { readDaemonInfo } from "../home/daemon-info.ts";
import { loadConfig } from "../home/config.ts";
import { factaPaths, type FactaPaths } from "../home/paths.ts";
import { ensurePrivateDir } from "../home/secure-fs.ts";
import { ensureToken } from "../home/token.ts";
import { FACTA_VERSION } from "../ipc/version.ts";
import { startDaemon, type RunningDaemon } from "./daemon.ts";
import { createHttpListener } from "./http/server.ts";
import { EXIT_ALREADY_RUNNING } from "./limits.ts";
import { createLogger, type Logger } from "./log.ts";
import { acquireDaemonLock, LockHeldError, wireDaemon, type DaemonRuntime } from "./wire.ts";

/*
 * The process entry for `facta daemon`: lock, wire, start, signals. The daemon writes nothing to
 * stdout; fatal startup errors go to stderr (and the log) so the service manager shows them.
 */

const EXIT_FATAL = 1;

function errName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/** `daemon.json` is a hint: when it is missing (the other daemon is still starting) the pid is left out. */
async function alreadyRunningMessage(paths: FactaPaths): Promise<string> {
  const info = await readDaemonInfo(paths);
  return info === null ? "Facta daemon is already running" : `Facta daemon is already running (pid ${info.pid})`;
}

function installFatalHandlers(log: Logger): void {
  const die = (msg: string) => (error: unknown) => {
    log.error(msg, { errName: errName(error) });
    process.exit(EXIT_FATAL);
  };
  process.on("uncaughtException", die("uncaught exception"));
  process.on("unhandledRejection", die("unhandled rejection"));
}

function installSignalHandlers(daemon: RunningDaemon): void {
  const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGBREAK"] : ["SIGTERM", "SIGINT"];
  for (const signal of signals) process.once(signal, () => void daemon.stop(signal));
}

/** Step 9: the model loads in the background, after the socket listens. A failure is logged, not fatal. */
function warmUpInBackground(runtime: DaemonRuntime, log: Logger): void {
  runtime.warmUp().catch((error: unknown) => log.warn("model warm-up failed", { errName: errName(error) }));
}

/** Runs the daemon in the foreground; resolves with the exit code once it has stopped. */
export async function runDaemon(): Promise<number> {
  let log: Logger | undefined;
  let lock: ReturnType<typeof acquireDaemonLock> | undefined;
  let runtime: DaemonRuntime | undefined;
  let paths: FactaPaths | undefined;
  try {
    paths = factaPaths();
    await ensurePrivateDir(paths.home);
    await ensurePrivateDir(paths.logsDir);
    // Logs startup failures until config.json is read; from then on the configured level applies.
    log = createLogger({ file: paths.daemonLog, level: "info" });
    lock = acquireDaemonLock(paths.lock);
    const config = await loadConfig(paths);
    log = createLogger({ file: paths.daemonLog, level: config.logLevel });
    installFatalHandlers(log);
    const token = await ensureToken(paths);
    runtime = await wireDaemon({ paths, config, log });
    const daemon = await startDaemon({ paths, config, runtime, lock, log, daemonVersion: FACTA_VERSION, token }, [createHttpListener]);
    installSignalHandlers(daemon);
    warmUpInBackground(runtime, log);
    await daemon.closed;
    return 0;
  } catch (error) {
    if (error instanceof LockHeldError && paths !== undefined) {
      process.stderr.write(`${await alreadyRunningMessage(paths)}\n`);
      return EXIT_ALREADY_RUNNING;
    }
    log?.error("daemon failed", { errName: errName(error) });
    process.stderr.write(`Facta daemon failed to start: ${error instanceof Error ? error.message : "unknown error"}\n`);
    await runtime?.close().catch(() => undefined);
    lock?.release();
    return EXIT_FATAL;
  }
}
