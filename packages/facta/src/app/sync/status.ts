import { decodeHlc } from "../../core/hlc.ts";
import type { Op } from "../../core/op/types.ts";
import type { Clock, Crypto, MemoryRecord, PendingEntry, Store } from "../../core/ports/index.ts";
import { reduceGroup } from "../../core/reduce/reduce-group.ts";
import { headsDigestInput } from "../../core/sync/heads-digest.ts";
import type { Heads, SyncStatus } from "../../core/sync/status-schema.ts";
import { componentFacts } from "./components.ts";

/*
 * The read model behind `facta status`. It writes one thing: the forks the user has now seen. The
 * excerpts are memory text, for the user's terminal only.
 */

export { headsSchema, statusJsonSchema, syncStatusSchema } from "../../core/sync/status-schema.ts";
export type { Heads, StatusJson, SyncStatus } from "../../core/sync/status-schema.ts";

const OUTBOUND_LIMIT = 50;
/** Each other list, so the answer fits one socket frame. */
const LIST_LIMIT = 500;
const EXCERPT_CHARS = 60;
const HEAD_PAGE = 200;
const SEEN_FORKS = "seenForks";

/** What only the daemon's loop knows. */
export type LoopSnapshot = Pick<SyncStatus, "state" | "lastPushAt" | "lastPullAt" | "nextAttemptAt" | "lastError">;

export interface SyncStatusDeps {
  readonly store: Store;
  readonly clock: Pick<Clock, "wallMs">;
  readonly crypto: Pick<Crypto, "group" | "hash">;
  readonly localDeviceId: string;
  readonly relayUrl: string | null;
  readonly mode: SyncStatus["mode"];
  readonly loop: LoopSnapshot;
  readonly indexingBacklog: () => Promise<number>;
  /** The forks of this answer count as seen from the next one on. */
  readonly markSeen?: boolean;
}

const iso = (ms: number): string => new Date(ms).toISOString();
const hlcTime = (hlc: string): string => iso(decodeHlc(hlc).wallMs);

type NameOf = (deviceId: string) => string;

async function deviceNames({ store, crypto }: SyncStatusDeps): Promise<NameOf> {
  const group = crypto.group();
  const names = group === null ? {} : reduceGroup(await store.ops.groupOps(), group.recovery.signPublicKey).deviceNames;
  return (deviceId) => (Object.hasOwn(names, deviceId) ? (names[deviceId] as string) : deviceId.slice(0, 8));
}

function outboundItem(op: Op): SyncStatus["outbound"]["items"][number] {
  const excerpt = Array.from(op.content?.text ?? "").slice(0, EXCERPT_CHARS).join("");
  return { opId: op.opId, type: op.structure.type, scope: op.content?.scope ?? null, excerpt, at: hlcTime(op.hlc) };
}

function clockOffset(hlc: string, nowMs: number): number | null {
  try {
    return decodeHlc(hlc).wallMs - nowMs;
  } catch {
    return null; // an unverified header can carry anything
  }
}

const heldItem = (entry: PendingEntry, nameOf: NameOf, nowMs: number): SyncStatus["held"][number] => ({
  opId: entry.opId,
  deviceId: entry.deviceId,
  deviceName: nameOf(entry.deviceId),
  reason: entry.reason.kind,
  clockOffsetMs: clockOffset(entry.header.hlc, nowMs),
  since: iso(entry.firstSeenAt),
});

async function seenForks(store: Store): Promise<ReadonlySet<string>> {
  const value = await store.sync.getValue(SEEN_FORKS);
  return new Set(value === undefined ? [] : (JSON.parse(value) as string[]));
}

/** Forks and dropped versions; marks the listed forks seen when asked. */
async function componentLists(deps: SyncStatusDeps, nameOf: NameOf) {
  const { forks, dropped } = await componentFacts(deps.store);
  const seen = await seenForks(deps.store);
  const listed = forks.slice(0, LIST_LIMIT).map((fork) => ({ ...fork, seen: seen.has(fork.demotedId) }));
  const unseen = listed.filter((fork) => !fork.seen).map((fork) => fork.demotedId);
  if (deps.markSeen === true && unseen.length > 0) {
    const next = JSON.stringify([...seen, ...unseen]);
    await deps.store.transact((tx) => tx.sync.setValue(SEEN_FORKS, next));
  }
  const droppedVersions = dropped.slice(0, LIST_LIMIT).map(({ versionId, forgetOpId, forget }) => ({
    versionId,
    forgetOpId,
    forgottenBy: nameOf(forget.deviceId),
    at: hlcTime(forget.hlc),
  }));
  return { forks: listed, droppedVersions, totals: { forks: forks.length, droppedVersions: dropped.length } };
}

export async function readSyncStatus(deps: SyncStatusDeps): Promise<SyncStatus> {
  const { store, localDeviceId, relayUrl, mode, loop } = deps;
  const nameOf = await deviceNames(deps);
  const pending = await store.sync.pending();
  const outbox = await store.sync.outbox(localDeviceId, OUTBOUND_LIMIT);
  const nowMs = deps.clock.wallMs();
  const { forks, droppedVersions, totals } = await componentLists(deps, nameOf);
  return {
    mode,
    relayUrl,
    ...loop,
    state: mode === "off" ? "off" : loop.state,
    frontier: { ...(await store.ops.frontier()) },
    outbound: { count: await store.sync.outboxCount(localDeviceId), items: outbox.map((entry) => outboundItem(entry.op)) },
    inbound: { awaitingBody: pending.filter((entry) => entry.reason.kind === "awaiting-body").length },
    held: pending.slice(0, LIST_LIMIT).map((entry) => heldItem(entry, nameOf, nowMs)),
    rejected: (await store.sync.rejected(LIST_LIMIT)).map((entry) => ({ ...entry })),
    forks,
    droppedVersions,
    totals: { held: pending.length, rejected: await store.sync.rejectedCount(), ...totals },
    indexingBacklog: await deps.indexingBacklog(),
  };
}

/** The live heads of every scope, as a count and a digest two replicas can compare. */
export async function readHeads({ store, crypto }: Pick<SyncStatusDeps, "store" | "crypto">): Promise<Heads> {
  const heads: MemoryRecord[] = [];
  let cursor: string | null = null;
  do {
    const page: Awaited<ReturnType<Store["memories"]["heads"]>> = await store.memories.heads(
      {},
      { limit: HEAD_PAGE, ...(cursor === null ? {} : { cursor }) },
    );
    heads.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  const input = headsDigestInput(heads.map(({ id, pinned }) => ({ versionId: id, pinned })));
  const hashed = crypto.hash(new TextEncoder().encode(input));
  return { count: heads.length, digest: Buffer.from(hashed, "base64url").toString("hex") };
}
