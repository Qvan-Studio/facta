import { compareHlc, decodeHlc, HLC_ZERO, type Hlc, type HlcString } from "../core/hlc.ts";
import { trustFieldsFor } from "../core/op/header.ts";
import type { Structure } from "../core/op/types.ts";
import type { Clock, OutboxEntry, Store } from "../core/ports/index.ts";
import { stampingFrom } from "./stamp-clock.ts";

/*
 * Where this device's trust ops are stamped (docs/design.md, "The sync client"): ahead of the
 * ordinary ops it has not sent, so a group with no room left does not hold a removal back.
 */

const isTrust = (structure: Structure): boolean => trustFieldsFor(structure).trustType !== undefined;

const latestOf = (stamps: readonly (HlcString | undefined)[]): Hlc =>
  stamps.reduce((latest, stamp) => {
    const hlc = stamp === undefined ? HLC_ZERO : decodeHlc(stamp);
    return compareHlc(hlc, latest) > 0 ? hlc : latest;
  }, HLC_ZERO);

const isUnsent = (entry: OutboxEntry): boolean => entry.state === "unsealed" || entry.state === "sealed";

/**
 * A clock whose stamps put trust ops ahead of this device's unsent ordinary ops, or null when there
 * is no room. Invariant: use it only when the last thing this process did with the relay is a
 * complete pull, in the same locked run. A push in between, whatever its result, breaks that: its
 * answer can be lost, and the relay then has ops this device still counts as unsent. A stamp before
 * those is refused for good.
 */
export async function clockBeforeUnsent(deps: { store: Store; clock: Clock; deviceId: string }): Promise<Clock | null> {
  const { store, clock, deviceId } = deps;
  const count = await store.sync.outboxCount(deviceId);
  const entries = await store.sync.outbox(deviceId, Math.max(1, count));
  const first = entries.find(isUnsent);
  if (first === undefined || isTrust(first.op.structure)) return null;
  const after = latestOf([
    ...(await store.ops.groupOps()).filter((op) => isTrust(op.structure)).map((op) => op.hlc),
    (await store.sync.pullFrontier())[deviceId],
    // The relay has these headers: a later stamp of this device must sort after them.
    ...entries.filter((entry) => entry.state === "headers-pushed").map((entry) => entry.op.hlc),
  ]);
  const from = { wallMs: decodeHlc(first.op.hlc).wallMs - 1, counter: 0 };
  return compareHlc(from, after) > 0 ? stampingFrom(clock, from) : null;
}
