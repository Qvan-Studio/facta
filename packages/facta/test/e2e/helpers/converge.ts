import { isDeepStrictEqual } from "node:util";
import { waitFor } from "./processes.ts";
import type { Replica, SyncReport } from "./replica.ts";

/* Waiting on what `facta status --json` says, never on time alone. */

const POLL_MS = 500;

const settled = ({ sync }: SyncReport): boolean =>
  sync.outbound.count === 0 && sync.held.length === 0 && sync.inbound.awaitingBody === 0;

/** Nothing waits on either side, and both have the same frontier and the same heads. */
export async function waitForConvergence(a: Replica, b: Replica, timeoutMs = 90_000): Promise<void> {
  const converged = async (): Promise<boolean> => {
    const [one, two] = await Promise.all([a.status(), b.status()]);
    return settled(one) && settled(two) && isDeepStrictEqual(one.sync.frontier, two.sync.frontier) && isDeepStrictEqual(one.heads, two.heads);
  };
  try {
    await waitFor("A and B to converge", timeoutMs, converged, POLL_MS);
  } catch (error) {
    throw new Error(`${(error as Error).message}\nA: ${a.lastStatus()}\nB: ${b.lastStatus()}`, { cause: error });
  }
}

export async function waitForStatus(replica: Replica, what: string, timeoutMs: number, holds: (report: SyncReport) => boolean): Promise<void> {
  try {
    await waitFor(`${replica.name}: ${what}`, timeoutMs, async () => holds(await replica.status()), POLL_MS);
  } catch (error) {
    throw new Error(`${(error as Error).message}\n${replica.lastStatus()}`, { cause: error });
  }
}

/** Every memory has its vector, so what recall does not find is not there. */
export const waitForIndexing = (replica: Replica): Promise<void> =>
  waitForStatus(replica, "everything indexed", 60_000, ({ sync }) => sync.indexingBacklog === 0);
