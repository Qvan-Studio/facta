import { TransportError, type TransportErrorKind } from "../../core/ports/index.ts";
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

/** After such a refusal the pull still runs, then the refusal is thrown (a failed pull wins). */
async function pushThenReceive(deps: SyncDeps): Promise<PushSummary> {
  try {
    return await push(deps);
  } catch (error) {
    if (!(error instanceof TransportError) || !PUSH_ONLY.has(error.kind)) throw error;
    await pull(deps);
    throw error;
  }
}

async function syncOnce(deps: SyncDeps): Promise<SyncSummary> {
  const first = await pushThenReceive(deps);
  const { preview: _, ...pulled } = await pull(deps);
  const second = await push(deps);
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
    push: () => serial(() => push(deps)),
    pull: (opts) => serial(() => pull(deps, opts)),
    syncOnce: () => serial(() => syncOnce(deps)),
  };
}
