import type { SyncStatus } from "../app/sync/status.ts";
import { printable } from "./printable.ts";
import type { StatusReport } from "./status-schema.ts";

/* The sync section of `facta status` for a person: every op that waits, and why. */

export type TimeText = (at: string | number) => string;

type Row = (label: string, value: string) => string;

const short = (id: string): string => id.slice(0, 8);

const ahead = (ms: number): string =>
  ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`;

function loopRows(sync: SyncStatus, row: Row, time: TimeText): string[] {
  const at = (value: string | null): string => (value === null ? "never" : time(value));
  return [
    row("sync", `${sync.mode}, ${sync.relayUrl}, ${sync.state}`),
    row("last push", at(sync.lastPushAt)),
    row("last pull", at(sync.lastPullAt)),
    ...(sync.nextAttemptAt === null ? [] : [row("next sync", time(sync.nextAttemptAt))]),
    ...(sync.lastError === null ? [] : [row("last error", printable(sync.lastError))]),
  ];
}

const andMore = (total: number, listed: number): string[] => (total > listed ? [`  and ${total - listed} more`] : []);

function outboundRows({ outbound, inbound }: SyncStatus, row: Row, time: TimeText): string[] {
  const items = outbound.items.map(({ type, scope, excerpt, at }) => {
    const what = [type, scope, excerpt === "" ? null : `"${excerpt}"`].filter((part) => part !== null);
    return `  ${printable(what.join("  "))}  ${time(at)}`;
  });
  return [
    row("to push", String(outbound.count)),
    ...items,
    ...andMore(outbound.count, outbound.items.length),
    row("to receive", `${inbound.awaitingBody} waiting for their content`),
  ];
}

function heldRows({ held, rejected, totals }: SyncStatus, row: Row, time: TimeText): string[] {
  const lines = held.map(({ opId, deviceName, reason, clockOffsetMs, since }) => {
    const clock = reason === "clock-ahead" && clockOffsetMs !== null ? `, its clock is ${ahead(clockOffsetMs)} ahead` : "";
    return `  ${short(opId)} from ${printable(deviceName)}: ${reason}${clock}; held since ${time(since)}`;
  });
  const refused = rejected.map(
    ({ opId, deviceId, why, at }) => `  ${short(opId)} from ${short(deviceId)}: ${why}; ${time(at)}`,
  );
  return [
    row("held ops", String(totals.held)),
    ...lines,
    ...andMore(totals.held, held.length),
    row("rejected", String(totals.rejected)),
    ...refused,
    ...andMore(totals.rejected, rejected.length),
  ];
}

function historyRows({ forks, droppedVersions, totals }: SyncStatus, row: Row, time: TimeText): string[] {
  const forked = forks.map(
    ({ winnerId, demotedId, seen }) =>
      `  ${short(winnerId)} kept, ${short(demotedId)} demoted${seen ? "" : " (new)"}`,
  );
  const dropped = droppedVersions.map(
    ({ versionId, forgottenBy, at }) => `  ${short(versionId)}: forgotten by ${printable(forgottenBy)} on ${time(at)}`,
  );
  return [
    row("forks", String(totals.forks)),
    ...forked,
    ...andMore(totals.forks, forks.length),
    row("dropped", String(totals.droppedVersions)),
    ...dropped,
    ...andMore(totals.droppedVersions, droppedVersions.length),
  ];
}

function retentionRows({ retention }: SyncStatus, row: Row, time: TimeText): string[] {
  const { lastPruneAt, contentGone, lostStructures, totals } = retention;
  const gone = contentGone.map(
    ({ opId, deviceId, seenAt }) =>
      `  warning: content deleted on the relay without a matching Forget, Trim or Expire: ${short(opId)} from ${short(deviceId)}; ${time(seenAt)}`,
  );
  const lost = lostStructures.map(
    ({ opId, deviceId, since }) =>
      `  error: the relay says the structure of ${short(opId)} from ${short(deviceId)} is gone, so it is not applied; since ${time(since)}`,
  );
  return [
    row("last prune", lastPruneAt === null ? "never" : time(lastPruneAt)),
    ...(retention.pruneWaitsForPull ? ["  warning: prune waits for a pull that reached the end of the log in the last 24 hours"] : []),
    ...gone,
    ...andMore(totals.contentGone, contentGone.length),
    ...lost,
    ...andMore(totals.lostStructures, lostStructures.length),
  ];
}

function resyncRows({ ignoredAfterResync, snapshot, totals }: SyncStatus, row: Row, time: TimeText): string[] {
  const ignored = ignoredAfterResync.map(({ type, excerpt, forgottenBy, at, seen }) => {
    const what = `${type}  "${excerpt}": its chain was forgotten by ${forgottenBy} on ${time(at)}`;
    return `  ${printable(what)}${seen ? "" : " (new)"}`;
  });
  const listed = totals.ignoredAfterResync === 0 ? [] : [`ignored after resync ${totals.ignoredAfterResync}`];
  return [...listed, ...ignored, ...andMore(totals.ignoredAfterResync, ignoredAfterResync.length), ...snapshotRows(snapshot, row, time)];
}

function snapshotRows(snapshot: SyncStatus["snapshot"], row: Row, time: TimeText): string[] {
  const { lastSeenId, lastProducedAt, lastBootstrapAt, lastRejection, lastRejectedAt, lastProduceError } = snapshot;
  const at = (value: string | null): string => (value === null ? "never" : time(value));
  const known = lastSeenId !== null || lastProducedAt !== null || lastBootstrapAt !== null;
  const seen = lastSeenId === null ? "none seen" : `seen ${short(lastSeenId)}`;
  return [
    ...(known ? [row("snapshot", `${seen}; produced ${at(lastProducedAt)}; applied ${at(lastBootstrapAt)}`)] : []),
    ...(lastRejection === null
      ? []
      : [row("warning", `the last snapshot was not applied on ${at(lastRejectedAt)} (${printable(lastRejection)}); synced from the op log instead`)]),
    ...(lastProduceError === null
      ? []
      : [row("warning", `this device could not make a snapshot (${printable(lastProduceError)}); sync is not affected`)]),
  ];
}

export function syncRows({ sync, syncProblem }: StatusReport, row: Row, time: TimeText): string[] {
  if (sync === undefined) {
    return [row("sync", syncProblem === undefined ? "n/a" : `unavailable: ${printable(syncProblem)}`)];
  }
  const waiting =
    sync.held.length + sync.rejected.length + sync.forks.length + sync.droppedVersions.length + sync.ignoredAfterResync.length;
  const lists = [...heldRows(sync, row, time), ...historyRows(sync, row, time), ...resyncRows(sync, row, time)];
  const retention = retentionRows(sync, row, time);
  if (sync.mode === "off") {
    return [row("sync", "off; run facta init --relay <url>"), ...(waiting > 0 ? lists : []), ...retention];
  }
  return [
    ...loopRows(sync, row, time),
    ...outboundRows(sync, row, time),
    row("to delete", `${sync.retention.queuedRelayDeletes} on the relay`),
    ...lists,
    ...retention,
    row("indexing", `${sync.indexingBacklog} to embed`),
  ];
}
