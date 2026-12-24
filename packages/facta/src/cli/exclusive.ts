import { DeviceCommandError } from "../app/device-errors.ts";

/*
 * The daemon lock for a whole command: while it is held, no daemon of this home runs, so no other
 * process stamps, pushes or changes keys. Everything that reaches the lock or a service is passed in.
 */

export interface DaemonControl {
  /** Null while another process holds the daemon lock. */
  lock(): { release(): void } | null;
  /** Asks a running daemon to stop and waits for its process to end. False when none was running. */
  stop(timeoutMs: number): Promise<boolean>;
  /** Best effort; true when a service of this home was started. */
  start(): Promise<boolean>;
}

export const LEFT_STOPPED = "The Facta daemon was stopped for this. It starts again with your next agent session.";

const IN_USE =
  "Another Facta command or the daemon is using this home, so nothing was changed. " +
  "Wait for it to finish, or stop the daemon, and try again.";
const GIVE_UP_AFTER_MS = 20_000;
const STOP_WAIT_MS = 5_000;
/** A service manager may start the daemon again at once. */
const RETRY_MS = 200;

/** Best effort: the daemon that was stopped is started again, or the user is told. */
async function startAgain(control: DaemonControl, onLeftStopped: () => void): Promise<void> {
  if (!(await control.start().catch(() => false))) onLeftStopped();
}

async function takeLock(
  control: DaemonControl,
  onLeftStopped: () => void,
): Promise<{ release(): void; readonly stopped: boolean }> {
  const deadline = Date.now() + GIVE_UP_AFTER_MS;
  let stopped = false;
  for (;;) {
    const lock = control.lock();
    if (lock !== null) return { release: () => lock.release(), stopped };
    if (Date.now() >= deadline) {
      // Another command holds it now, and the daemon stopped here would stay stopped.
      if (stopped) await startAgain(control, onLeftStopped);
      throw new DeviceCommandError(IN_USE);
    }
    // A daemon that is slow to leave is asked again until the deadline, which says so. One that fails
    // to stop was running; another command that holds the lock is no daemon to start again.
    const running = await control.stop(STOP_WAIT_MS).catch(() => true);
    stopped ||= running;
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

export async function withExclusive<T>(
  control: DaemonControl,
  run: () => Promise<T>,
  onLeftStopped: () => void,
): Promise<T> {
  const lock = await takeLock(control, onLeftStopped);
  try {
    return await run();
  } finally {
    lock.release();
    // After the release: the daemon that starts now takes the lock itself.
    if (lock.stopped) await startAgain(control, onLeftStopped);
  }
}
