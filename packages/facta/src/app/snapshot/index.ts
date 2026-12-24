import { maybeBootstrap } from "./bootstrap.ts";
import { dropStaleRejection } from "./handled.ts";
import { maybeProduce } from "./produce.ts";
import { finishResync, noteGap } from "./resync.ts";
import { writeValues } from "./state.ts";
import { KEYS, type SnapshotDeps } from "./types.ts";

export type * from "./types.ts";

export interface SnapshotService {
  /** Before a push that no bootstrap precedes. `forced` is `facta sync --resync`. */
  beforePush(opts?: { readonly forced?: boolean }): Promise<void>;
  /** Before a pull. */
  maybeBootstrap(opts?: { readonly forced?: boolean }): Promise<void>;
  /** After a pull that succeeded: remembers when, settles a resync, drops a stale warning. */
  pulled(): Promise<void>;
  /** After a sync cycle that succeeded. */
  maybeProduce(): Promise<void>;
}

/** Binds `deps`. The caller runs these one after another, never two at once. */
export function createSnapshotService(deps: SnapshotDeps): SnapshotService {
  return {
    beforePush: (opts) => noteGap(deps, opts?.forced),
    maybeBootstrap: (opts) => maybeBootstrap(deps, opts),
    async pulled() {
      await finishResync(deps);
      await writeValues(deps.store, { [KEYS.lastPullAt]: deps.clock.wallMs() });
      await dropStaleRejection(deps);
    },
    maybeProduce: () => maybeProduce(deps),
  };
}
