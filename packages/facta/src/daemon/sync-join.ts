import { isAdmitted, NOT_ADMITTED } from "../app/admission.ts";
import { hookSync } from "../app/sync/hooks.ts";
import type { PullSummary, SyncService, SyncSummary } from "../app/sync/index.ts";
import type { Crypto, Store } from "../core/ports/index.ts";
import type { SyncConfig } from "../home/config.ts";
import { JOIN_CUT_SHORT_MESSAGE, JOIN_UNCHECKED_MESSAGE, SyncUnavailableError } from "./sync-errors.ts";

/*
 * A join that config.json marks as unfinished (docs/design.md, "Pairing"): it is running, could not
 * pull, failed the check, or was killed. Every later pull checks again, and a pass restores the
 * mode. The daemon and the commands that sync without one both go through here.
 */

export interface PendingJoinDeps {
  readonly store: Store;
  readonly crypto: Crypto;
  readonly deviceId: string;
  /** Read at each use: the settings change while the service lives. */
  readonly pendingJoin: () => SyncConfig["pendingJoin"] | Promise<SyncConfig["pendingJoin"]>;
  /** Restores the mode in config.json and has the daemon read it. */
  readonly endPause: () => Promise<void>;
}

/** The group was never taken up here: this device has none, or only its own unregistered one. */
const cutShort = (crypto: Crypto): boolean => crypto.group() === null || crypto.pendingBootstrap() !== null;

/** What the user has to do, or undefined when no join is waiting. */
export function joinNotice(crypto: Crypto, pending: SyncConfig["pendingJoin"]): string | undefined {
  if (pending === undefined) return undefined;
  return cutShort(crypto) ? JOIN_CUT_SHORT_MESSAGE : JOIN_UNCHECKED_MESSAGE;
}

/** After a cut-short join, syncing would register this device's own group on the new relay. */
export function refuseCutShortJoin(crypto: Crypto, pending: SyncConfig["pendingJoin"]): void {
  if (pending !== undefined && cutShort(crypto)) throw new SyncUnavailableError(JOIN_CUT_SHORT_MESSAGE);
}

const summed = (a: PullSummary, b: SyncSummary): SyncSummary => ({
  ...b,
  applied: a.applied + b.applied,
  held: a.held + b.held,
  rejected: a.rejected + b.rejected,
  released: a.released + b.released,
});

/**
 * `service` while a join may be waiting: nothing is pushed until the check has passed, the check
 * follows every pull that wrote something, and a failed check fails the call.
 */
export function checkingJoin(service: SyncService, deps: PendingJoinDeps): SyncService {
  async function check(): Promise<void> {
    const pending = await deps.pendingJoin();
    if (pending === undefined) return;
    const { deviceAddOpId } = pending;
    // Without an id the join never took up a group, so the one here is this device's own.
    const passed =
      deviceAddOpId === undefined
        ? !cutShort(deps.crypto)
        : await isAdmitted(deps, { deviceAddOpId, deviceId: deps.deviceId });
    if (!passed) throw new SyncUnavailableError(NOT_ADMITTED);
    await deps.endPause();
  }
  const checked: SyncService = hookSync(service, {
    async pull(next, opts) {
      const summary = await next();
      if (opts?.dryRun !== true) await check();
      return summary;
    },
    async push(next) {
      if ((await deps.pendingJoin()) !== undefined) throw new SyncUnavailableError(JOIN_UNCHECKED_MESSAGE);
      return next();
    },
    async syncOnce(next) {
      if ((await deps.pendingJoin()) === undefined) return next();
      // Pull and check first: a refused push must not stand in the way of the check.
      const first = await checked.pull();
      return summed(first, await next());
    },
  });
  return checked;
}
