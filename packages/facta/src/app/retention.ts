import { decodeHlc } from "../core/hlc.ts";
import { DAY_MS } from "../core/keeper.ts";
import type { Clock, ContentGoneEntry, Store, Transport } from "../core/ports/index.ts";
import { reduceComponent } from "../core/reduce/reduce-component.ts";
import { EXPIRE_CONTENT_GRACE_MS, expiredContentOpIds, GONE_UNEXPLAINED_WARN_MS, latestHeldMs } from "../core/retention.ts";
import type { RetentionStatus } from "../core/sync/status-schema.ts";
import { rereduceInTx } from "./apply-ops.ts";
import type { OpenLogGate } from "./deps.ts";
import { PRUNE_PAGE } from "./limits.ts";

/*
 * Retention over sync (docs/design.md, "Retention contract"). The sync service calls this file,
 * never the reverse. Logs carry counts only.
 */

/** #28's limit on one `deleteBodies`. */
const DELETE_BATCH = 1000;
/** Each list in the status, so the answer fits one socket frame. */
const LIST_LIMIT = 500;
/** A structure the relay says is gone is asked for again only this much later. */
export const LOST_STRUCTURE_RETRY_MS = DAY_MS;

export const LAST_PRUNE_AT = "lastPruneAt";
/**
 * The sync group whose log this device holds up to the last page: cleared as a pull applies a page
 * (app/sync/commit.ts), set again once a pull reached the last one (app/sync/pull.ts).
 */
export const CAUGHT_UP_GROUP = "caughtUpGroup";
/** When that pull finished, in local wall ms. */
export const CAUGHT_UP_AT = "caughtUpAt";
/** An older one no longer counts: an offline device keeps its mark, and learns nothing. */
export const CAUGHT_UP_MAX_AGE_MS = DAY_MS;

/**
 * Whether cleaning may rest on the log of `syncGroupId`, given the stored mark: it was pulled to
 * its end within the last 24 hours. A time ahead of the clock means the clock was set back, so it
 * does not count either.
 */
export function isCaughtUp(
  syncGroupId: string,
  nowMs: number,
  mark: { readonly group: string | undefined; readonly at: string | undefined },
): boolean {
  if (mark.group !== syncGroupId || mark.at === undefined) return false;
  const age = nowMs - Number(mark.at);
  return age >= 0 && age <= CAUGHT_UP_MAX_AGE_MS;
}

/** `isCaughtUp` over the store. */
export async function readCaughtUp(store: Store, syncGroupId: string, nowMs: number): Promise<boolean> {
  const [group, at] = [await store.sync.getValue(CAUGHT_UP_GROUP), await store.sync.getValue(CAUGHT_UP_AT)];
  return isCaughtUp(syncGroupId, nowMs, { group, at });
}
/** `contentNeverUploaded:<opId>`: the op was completed and the relay never got its content. */
export const NEVER_UPLOADED = "contentNeverUploaded:";

export interface RetentionLogEvent {
  readonly event: "expired-content-dropped" | "relay-deletes-sent";
  readonly count: number;
}

export interface RetentionDeps {
  readonly store: Store;
  readonly transport: Transport | null; // null: nothing is sent from here
  readonly clock: Pick<Clock, "wallMs">;
  readonly log: (event: RetentionLogEvent) => void;
  /** As `AppDeps.logGate`: the sweep drops nothing while it is closed. */
  readonly logGate?: OpenLogGate;
}

export interface RetentionService {
  sweepExpired(): Promise<{ componentsSwept: number; contentDropped: number }>;
  sendRelayDeletes(): Promise<{ sent: number }>;
  status(): Promise<RetentionStatus>;
}

/** Which deletes to send: a Forget's or Trim's only, or those of a standing Expire too. */
export type DeleteScope = "removals" | "all";

/**
 * The queued deletes the reduced state still justifies. A Forget or a Trim never stops holding,
 * and content the relay never got has no copy there to keep. An Expire stops holding when a revival
 * arrives between the sweep that queued the delete and now, and does not count while a held op may
 * be one: the relay then keeps the content, and the delete stays queued.
 */
async function stillJustified(store: Store, opIds: readonly string[], nowMs: number, scope: DeleteScope): Promise<string[]> {
  const expiredByComponent = new Map<string, ReadonlySet<string>>();
  const justified: string[] = [];
  const heldMs = latestHeldMs((await store.sync.pending()).map((entry) => entry.header.hlc));
  for (const opId of opIds) {
    if ((await store.sync.getValue(NEVER_UPLOADED + opId)) !== undefined) {
      justified.push(opId);
      continue;
    }
    const record = await store.memories.get(opId);
    if (record === null) continue;
    if (record.forgottenBy === null && record.trimmedBy === null) {
      if (scope === "removals") continue;
      let expired = expiredByComponent.get(record.componentId);
      if (expired === undefined) {
        const ops = await store.ops.forComponent(opId);
        expired = new Set(expiredContentOpIds(ops, reduceComponent(ops), nowMs, heldMs));
        expiredByComponent.set(record.componentId, expired);
      }
      if (!expired.has(opId)) continue;
    }
    justified.push(opId);
  }
  return justified;
}

/**
 * Sends every queued delete whose justification is on the relay and still holds, and marks each
 * batch sent. One that no longer holds stays queued and is passed over. A TransportError is thrown
 * on, with the rest still queued.
 */
export async function sendRelayDeletes(
  store: Store,
  transport: Transport,
  nowMs: number,
  scope: DeleteScope = "all",
): Promise<number> {
  let sent = 0;
  let held = 0;
  for (;;) {
    const ready = await store.sync.relayDeletesReady(DELETE_BATCH, held);
    const opIds = await stillJustified(store, ready, nowMs, scope);
    held += ready.length - opIds.length;
    if (opIds.length > 0) {
      await transport.deleteBodies(opIds);
      await store.transact((tx) => tx.sync.markRelayDeleted(opIds));
      sent += opIds.length;
    }
    if (ready.length < DELETE_BATCH) return sent;
  }
}

/** One transaction per page of expired components, each asking the gate; a closed one ends the sweep. */
async function sweepExpired({ store, clock, logGate }: RetentionDeps): Promise<{ componentsSwept: number; contentDropped: number }> {
  const open = (await logGate?.()) ?? (() => true);
  let componentsSwept = 0;
  let contentDropped = 0;
  let cursor: string | null = null;
  do {
    const page: Awaited<ReturnType<Store["memories"]["expiredComponents"]>> = await store.memories.expiredComponents({
      cursor,
      limit: PRUNE_PAGE,
    });
    if (page.componentIds.length > 0) {
      const nowMs = clock.wallMs();
      const result = await store.transact((tx) => (open(tx) ? rereduceInTx(tx, page.componentIds, nowMs) : null));
      if (result === null) break;
      componentsSwept += result.states.length;
      contentDropped += result.dropped.length;
    }
    cursor = page.cursor;
  } while (cursor !== null);
  return { componentsSwept, contentDropped };
}

/**
 * An Expire that stood for the grace period when the content was seen to be gone explains it, even
 * if a later revival set that Expire aside: a device may have deleted the content rightly by then.
 */
async function explainedByOldExpire(store: Store, { opId, seenAt }: ContentGoneEntry): Promise<boolean> {
  const ops = await store.ops.forComponent(opId);
  return ops.some((op) => op.structure.type === "expire/v1" && decodeHlc(op.hlc).wallMs <= seenAt - EXPIRE_CONTENT_GRACE_MS);
}

async function unexplainedGone(store: Store, nowMs: number): Promise<ContentGoneEntry[]> {
  const unexplained: ContentGoneEntry[] = [];
  for (const entry of await store.sync.contentGone()) {
    if (nowMs - entry.seenAt < GONE_UNEXPLAINED_WARN_MS || (await explainedByOldExpire(store, entry))) continue;
    unexplained.push(entry);
  }
  return unexplained;
}

/** What `facta status` says about retention. `syncGroupId`: the group synced over a relay, or null. */
export async function readRetention(store: Store, nowMs: number, syncGroupId: string | null = null): Promise<RetentionStatus> {
  const lastPrune = await store.sync.getValue(LAST_PRUNE_AT);
  const unexplained = await unexplainedGone(store, nowMs);
  const caughtUp = syncGroupId === null || (await readCaughtUp(store, syncGroupId, nowMs));
  const lost = (await store.sync.pending()).filter(
    ({ reason }) => reason.kind === "awaiting-body" && reason.part === "structure" && reason.lastError === "gone",
  );
  return {
    lastPruneAt: lastPrune === undefined ? null : new Date(Number(lastPrune)).toISOString(),
    pruneWaitsForPull: !caughtUp,
    queuedRelayDeletes: await store.sync.relayDeletesQueued(),
    contentGone: unexplained.slice(0, LIST_LIMIT).map((entry) => ({ ...entry })),
    lostStructures: lost.slice(0, LIST_LIMIT).map(({ opId, deviceId, firstSeenAt }) => ({
      opId,
      deviceId,
      since: new Date(firstSeenAt).toISOString(),
    })),
    totals: { contentGone: unexplained.length, lostStructures: lost.length },
  };
}

export function createRetentionService(deps: RetentionDeps): RetentionService {
  return {
    async sweepExpired() {
      const swept = await sweepExpired(deps);
      if (swept.contentDropped > 0) deps.log({ event: "expired-content-dropped", count: swept.contentDropped });
      return swept;
    },
    async sendRelayDeletes() {
      const sent = deps.transport === null ? 0 : await sendRelayDeletes(deps.store, deps.transport, deps.clock.wallMs());
      if (sent > 0) deps.log({ event: "relay-deletes-sent", count: sent });
      return { sent };
    },
    status: () => readRetention(deps.store, deps.clock.wallMs()),
  };
}
