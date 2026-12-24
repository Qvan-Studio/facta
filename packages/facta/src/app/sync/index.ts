import { pull } from "./pull.ts";
import { push } from "./push.ts";
import { registerGroup } from "./register-group.ts";
import type { SyncDeps, SyncService, SyncSummary } from "./types.ts";

export type * from "./types.ts";

async function syncOnce(deps: SyncDeps): Promise<SyncSummary> {
  const first = await push(deps);
  const { preview: _, ...pulled } = await pull(deps);
  const second = await push(deps);
  return { ...pulled, pushed: first.pushed + second.pushed, conflicts: first.conflicts + second.conflicts };
}

/** Binds `deps`. Calls run one after another: two pushes at once would seal an op twice. */
export function createSyncService(deps: SyncDeps): SyncService {
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run);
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
