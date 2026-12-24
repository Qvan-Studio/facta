import { decodeHlc } from "../../core/hlc.ts";
import type { Op } from "../../core/op/types.ts";
import type { Clock, Crypto, MemoryRecord, PendingEntry, Store } from "../../core/ports/index.ts";
import { reduceGroup } from "../../core/reduce/reduce-group.ts";
import { headsDigestInput } from "../../core/sync/heads-digest.ts";
import type { Heads, SyncStatus } from "../../core/sync/status-schema.ts";
import { readRetention } from "../retention.ts";
import { readSeenForks } from "../seen-forks.ts";
import { readIgnoredAfterResync, readSnapshotStatus } from "../snapshot/status.ts";
import { componentFacts } from "./components.ts";

/*
 * The read model behind `facta status`. It writes nothing: what a user has seen (forks, and ops
 * ignored after a resync) is marked once the answer has reached them. The excerpts are memory text,
 * for the user's terminal only.
 */

export { headsSchema, statusJsonSchema, syncStatusSchema } from "../../core/sync/status-schema.ts";
export type { Heads, StatusJson, SyncStatus } from "../../core/sync/status-schema.ts";

const OUTBOUND_LIMIT = 50;
/** Each other list, so the answer fits one socket frame. */
const LIST_LIMIT = 500;
const EXCERPT_CHARS = 60;
const HEAD_PAGE = 200;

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

/** Forks and dropped versions. The forks not seen yet come first, so the cap never hides one. */
async function componentLists(deps: SyncStatusDeps, nameOf: NameOf) {
  const { forks, dropped } = await componentFacts(deps.store);
  const seen = await readSeenForks(deps.store);
  const marked = forks.map((fork) => ({ ...fork, seen: seen.has(fork.demotedId) }));
  const listed = [...marked.filter((f) => !f.seen), ...marked.filter((f) => f.seen)].slice(0, LIST_LIMIT);
  const droppedVersions = dropped.slice(0, LIST_LIMIT).map(({ versionId, forgetOpId, forget }) => ({
    versionId,
    forgetOpId,
    forgottenBy: nameOf(forget.deviceId),
    at: hlcTime(forget.hlc),
  }));
  return { forks: listed, droppedVersions, totals: { forks: forks.length, droppedVersions: dropped.length } };
}

async function ignoredList(deps: SyncStatusDeps, nameOf: NameOf) {
  const { entries, total } = await readIgnoredAfterResync(deps.store, LIST_LIMIT);
  const listed = entries.map(({ opId, opType, excerpt, forgottenBy, forgottenAt, seen }) => ({
    opId,
    type: opType,
    excerpt,
    forgottenBy: nameOf(forgottenBy),
    at: hlcTime(forgottenAt),
    seen,
  }));
  return { listed, total };
}

export async function readSyncStatus(deps: SyncStatusDeps): Promise<SyncStatus> {
  const { store, localDeviceId, relayUrl, mode, loop } = deps;
  const nameOf = await deviceNames(deps);
  const pending = await store.sync.pending();
  const outbox = await store.sync.outbox(localDeviceId, OUTBOUND_LIMIT);
  const nowMs = deps.clock.wallMs();
  const { forks, droppedVersions, totals } = await componentLists(deps, nameOf);
  const ignored = await ignoredList(deps, nameOf);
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
    totals: {
      held: pending.length,
      rejected: await store.sync.rejectedCount(),
      ...totals,
      ignoredAfterResync: ignored.total,
    },
    indexingBacklog: await deps.indexingBacklog(),
    // With a relay but no group there is nothing caught up with, so the empty id never matches.
    retention: await readRetention(store, nowMs, relayUrl === null ? null : (deps.crypto.group()?.syncGroupId ?? "-")),
    ignoredAfterResync: ignored.listed,
    snapshot: await readSnapshotStatus(store),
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
