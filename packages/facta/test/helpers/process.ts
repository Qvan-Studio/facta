import { rm } from "node:fs/promises";

export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export async function waitUntil(done: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await done()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return done();
}

/**
 * Removes the home of a daemon that ran as its own process. Windows refuses to delete a process's
 * working directory (EBUSY) and can hold it briefly after the pid is gone, so this retries: 5.5 s in all.
 */
export const removeSpawnedHome = (home: string): Promise<void> =>
  rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
