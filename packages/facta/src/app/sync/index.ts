import { TransportError, type TransportErrorKind } from "../../core/ports/index.ts";
import { readCaughtUp, sendRelayDeletes, type DeleteScope } from "../retention.ts";
import { backfill } from "./backfill.ts";
import { pull, pullToEnd } from "./pull.ts";
import { push } from "./push.ts";
import { asRefusal, refusedByLog } from "./refused.ts";
import { registerGroup } from "./register-group.ts";
import { relayChange } from "./relay-origin.ts";
import type { SnapshotService } from "../snapshot/index.ts";
import { createSyncSnapshots } from "./snapshot.ts";
import type { PullSummary, PushSummary, SyncDeps, SyncService, SyncSummary } from "./types.ts";

export type * from "./types.ts";

/** Refusals of a push that leave reading unharmed: a full group must still receive. */
const PUSH_ONLY: ReadonlySet<TransportErrorKind> = new Set([
  "over-quota",
  "payload-too-large",
  "out-of-order",
  // A trust op the relay refuses may be what the pull explains: this device's own removal.
  "forbidden",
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

/** A pull that writes, what a resync settles after it, and the content a snapshot left out. */
async function receive(deps: SyncDeps, snapshots: SnapshotService): Promise<PullSummary> {
  const { summary, complete } = await pullToEnd(deps);
  await snapshots.pulled({ complete });
  await backfill(deps);
  return summary;
}

/** The snapshot, then the tail from the frontier the device had before it. */
async function bootstrapAndReceive(deps: SyncDeps, snapshots: SnapshotService, forced: boolean): Promise<PullSummary> {
  await snapshots.maybeBootstrap({ forced });
  return receive(deps, snapshots);
}

/** After such a refusal the rest still runs, then the refusal is thrown (a failed pull wins). */
async function pushThenReceive(deps: SyncDeps, snapshots: SnapshotService, forced: boolean): Promise<PushSummary> {
  try {
    return await push(deps);
  } catch (error) {
    if (!(error instanceof TransportError) || !PUSH_ONLY.has(error.kind)) throw error;
    // Deleting is how a full group gets room again. A Forget or Trim goes only once it is on the
    // relay whole, so one the group has no room left for waits, and so does its delete.
    await deleteQueued(deps, "removals");
    await bootstrapAndReceive(deps, snapshots, forced);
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

/**
 * The push comes first, so a bootstrap that uses up the relay's rate limit cannot hold local ops
 * back. A resync still sees what was unpushed: `beforePush` remembers it.
 */
async function syncOnce(deps: SyncDeps, snapshots: SnapshotService, forced: boolean): Promise<SyncSummary> {
  await snapshots.beforePush({ forced });
  const first = await pushThenReceive(deps, snapshots, forced);
  const early = await deleteQueued(deps, "removals");
  const { preview: _, ...pulled } = await bootstrapAndReceive(deps, snapshots, forced);
  // An Expire's delete waits for the pull: a revival may be sitting on the relay.
  const refused = early ?? (await deleteQueued(deps, "all"));
  const second = await push(deps);
  if (refused !== null) throw refused;
  await snapshots.maybeProduce();
  return { ...pulled, pushed: first.pushed + second.pushed, conflicts: first.conflicts + second.conflicts };
}

/**
 * Binds `deps`. Calls run one after another: two pushes at once would seal an op twice. Each is
 * refused, with nothing sent, when the group is registered on another relay or this device's log
 * shows it was removed.
 */
export function createSyncService(deps: SyncDeps): SyncService {
  const snapshots = createSyncSnapshots(deps);
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(async () => {
      const refused = (await relayChange(deps.store, deps.relayOrigin)) ?? (await refusedByLog(deps));
      if (refused !== null) throw refused;
      return run().catch(async (error: unknown) => {
        throw await asRefusal(deps, error);
      });
    });
    queue = next.catch(() => undefined);
    return next;
  };
  return {
    registerGroup: (options) => serial(() => registerGroup(deps, options)),
    push: () =>
      serial(async () => {
        await snapshots.beforePush();
        return pushAndDelete(deps);
      }),
    pull: (opts) =>
      serial(async () => {
        if (opts?.dryRun === true) return pull(deps, opts);
        return bootstrapAndReceive(deps, snapshots, false);
      }),
    syncOnce: (opts) => serial(() => syncOnce(deps, snapshots, opts?.resync === true)),
  };
}
