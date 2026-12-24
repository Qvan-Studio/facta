import { DeviceCommandError } from "../app/device-errors.ts";

/*
 * The daemon lock for a whole command: while it is held, no daemon of this home runs, so no other
 * process stamps, pushes or changes keys. Everything that reaches the lock or a service is passed in.
 */

export interface DaemonControl {
  /** Null while another process holds the daemon lock. */
  lock(): { release(): void } | null;
  /** Asks a running daemon to stop and waits for its process to end. No-op without one. */
  stop(timeoutMs: number): Promise<void>;
  /** Best effort; true when a service of this home was started. */
  start(): Promise<boolean>;
}

export const LEFT_STOPPED = "The Facta daemon was stopped for this. It starts again with your next agent session.";

const KEEPS_RUNNING = "The Facta daemon keeps running, so nothing was changed. Stop it and try again.";
const GIVE_UP_AFTER_MS = 20_000;
const STOP_WAIT_MS = 5_000;
/** A service manager may start the daemon again at once. */
const RETRY_MS = 200;

async function takeLock(control: DaemonControl): Promise<{ release(): void; readonly stopped: boolean }> {
  const deadline = Date.now() + GIVE_UP_AFTER_MS;
  let stopped = false;
  for (;;) {
    const lock = control.lock();
    if (lock !== null) return { release: () => lock.release(), stopped };
    if (Date.now() >= deadline) throw new DeviceCommandError(KEEPS_RUNNING);
    stopped = true;
    // A daemon that is slow to leave is asked again until the deadline, which says so.
    await control.stop(STOP_WAIT_MS).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

export async function withExclusive<T>(
  control: DaemonControl,
  run: () => Promise<T>,
  onLeftStopped: () => void,
): Promise<T> {
  const lock = await takeLock(control);
  try {
    return await run();
  } finally {
    lock.release();
    // After the release: the daemon that starts now takes the lock itself.
    if (lock.stopped && !(await control.start().catch(() => false))) onLeftStopped();
  }
}
