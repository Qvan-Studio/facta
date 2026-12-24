import { TransportError, type TransportErrorKind } from "../../core/ports/index.ts";
import { readCaughtUp, sendRelayDeletes, type DeleteScope } from "../retention.ts";
import { pull } from "./pull.ts";
import { push } from "./push.ts";
import { registerGroup } from "./register-group.ts";
import { relayChange } from "./relay-origin.ts";
import type { PushSummary, SyncDeps, SyncService, SyncSummary } from "./types.ts";

export type * from "./types.ts";

/** Refusals of a push that leave reading unharmed: a full group must still receive. */
const PUSH_ONLY: ReadonlySet<TransportErrorKind> = new Set([
  "over-quota",
  "payload-too-large",
  "out-of-order",
  "hash-mismatch",
  "conflict",
]);

/** The queued relay deletes. A refusal is returned, not thrown: it must not stop the pull. */
async function deleteQueued(deps: SyncDeps, wanted: DeleteScope): Promise<TransportError | null> {
  // A pull that stopped short may not have reached the revival that keeps expired content.
  const caughtUp = await readCaughtUp(deps.store, deps.currentSyncGroupId(), deps.clock.wallMs());
  const scope = caughtUp ? wanted : "removals";
  try {
    await sendRelayDeletes(deps.store, deps.transport, deps.clock.wallMs(), scope);
    return null;
  } catch (error) {
    if (!(error instanceof TransportError)) throw error;
    return error;
  }
}

/** After such a refusal the pull still runs, then the refusal is thrown (a failed pull wins). */
async function pushThenReceive(deps: SyncDeps): Promise<PushSummary> {
  try {
    return await push(deps);
  } catch (error) {
    if (!(error instanceof TransportError) || !PUSH_ONLY.has(error.kind)) throw error;
    // Deleting is how a full group gets room again. A Forget or Trim goes only once it is on the
    // relay whole, so one the group has no room left for waits, and so does its delete.
    await deleteQueued(deps, "removals");
    await pull(deps);
    await deleteQueued(deps, "all");
    throw error;
  }
}

/** `facta push`: then the deletes of what a Forget or Trim removed, now that its op is there. */
async function pushAndDelete(deps: SyncDeps): Promise<PushSummary> {
  const summary = await push(deps);
  const refused = await deleteQueued(deps, "removals");
  if (refused !== null) throw refused;
  return summary;
}

async function syncOnce(deps: SyncDeps): Promise<SyncSummary> {
  const first = await pushThenReceive(deps);
  const early = await deleteQueued(deps, "removals");
  const { preview: _, ...pulled } = await pull(deps);
  // An Expire's delete waits for the pull: a revival may be sitting on the relay.
  const refused = early ?? (await deleteQueued(deps, "all"));
  const second = await push(deps);
  if (refused !== null) throw refused;
  return { ...pulled, pushed: first.pushed + second.pushed, conflicts: first.conflicts + second.conflicts };
}

/**
 * Binds `deps`. Calls run one after another: two pushes at once would seal an op twice. Each is
 * refused, with nothing sent, when the group is registered on another relay.
 */
export function createSyncService(deps: SyncDeps): SyncService {
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(async () => {
      const refused = await relayChange(deps.store, deps.relayOrigin);
      if (refused !== null) throw refused;
      return run();
    });
    queue = next.catch(() => undefined);
    return next;
  };
  return {
    registerGroup: () => serial(() => registerGroup(deps)),
    push: () => serial(() => pushAndDelete(deps)),
    pull: (opts) => serial(() => pull(deps, opts)),
    syncOnce: () => serial(() => syncOnce(deps)),
  };
}
