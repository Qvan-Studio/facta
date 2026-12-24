import { lstat } from "node:fs/promises";
import { readDaemonInfo } from "../../home/daemon-info.ts";
import { serviceSpec } from "../service/spec.ts";
import type { ServiceManager } from "../service/types.ts";
import { StepFailure, type InitContext } from "./contract.ts";

/* Stopping the daemon, bringing it up through the service and waiting for it. */

const STOP_WAIT_MS = 10_000;
const POLL_MS = 200;

/** The new daemon did not come up: an upgrade goes back to the version before. */
export class DaemonStartError extends StepFailure {
  constructor(message: string, logPath: string) {
    super(message, `The daemon's log is at ${logPath}. Run facta status for more.`);
    this.name = "DaemonStartError";
  }
}

export const stopByHand = (pid: number | null): string =>
  `Stop the running Facta daemon${pid === null ? "" : ` (pid ${pid})`}, then start a new agent session.`;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  );

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The running daemon's version; null when none runs or it does not say. */
export const runningVersion = (ctx: InitContext): Promise<string | null> => ctx.daemon.version().catch(() => null);

/** The service of this home, when one is installed and its manager can be used. */
export async function ownService({ service }: InitContext): Promise<ServiceManager | null> {
  if (service === null) return null;
  const state = await service.state();
  return state === "running" || state === "stopped" ? service : null;
}

/** `daemon.shutdown`, then a wait for the daemon to be gone. */
export async function stopDaemon({ daemon, paths, print }: InitContext): Promise<void> {
  // Read first: a daemon that does stop, late, removes the file.
  const pid = (await readDaemonInfo(paths))?.pid ?? null;
  try {
    await daemon.shutdown();
  } catch (error) {
    // `current` is already switched: the agents must still be registered.
    throw new StepFailure(`Could not stop the running daemon: ${messageOf(error)}`, stopByHand(pid));
  }
  // The daemon removes daemon.json last but one, just before it releases its lock.
  const deadline = Date.now() + STOP_WAIT_MS;
  while (await exists(paths.daemonInfo)) {
    if (Date.now() >= deadline) {
      print(`The old daemon is still stopping after ${STOP_WAIT_MS / 1000} seconds.`);
      return;
    }
    await pause(POLL_MS);
  }
}

async function waitForVersion(ctx: InitContext): Promise<void> {
  const deadline = Date.now() + ctx.startTimeoutMs;
  while ((await runningVersion(ctx)) !== ctx.version) {
    if (Date.now() >= deadline) {
      const seconds = Math.round(ctx.startTimeoutMs / 1000);
      throw new DaemonStartError(
        `The Facta daemon ${ctx.version} did not start within ${seconds} seconds. Its log is at ${ctx.paths.daemonLog}.`,
        ctx.paths.daemonLog,
      );
    }
    await pause(POLL_MS);
  }
}

/** Runs `work` on the service and waits for this version's daemon. Every failure is a `DaemonStartError`. */
async function bringUp(ctx: InitContext, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    throw new DaemonStartError(`Could not start the service: ${messageOf(error)}`, ctx.paths.daemonLog);
  }
  await waitForVersion(ctx);
}

export const restartService = (ctx: InitContext, service: ServiceManager): Promise<void> => bringUp(ctx, () => service.restart());

/** Writes and registers the definition, then (re)starts the service. */
export const installAndStart = (ctx: InitContext, service: ServiceManager): Promise<void> =>
  bringUp(ctx, async () => {
    const { started } = await service.install(serviceSpec(ctx.platform, ctx.paths));
    await (started ? service.start() : service.restart());
  });
