import { decodeHlc } from "./hlc.ts";
import { DAY_MS, EXPIRED_CONTENT_RETENTION_DAYS } from "./keeper.ts";
import type { OpId } from "./op/ids.ts";
import type { Op } from "./op/types.ts";
import type { ChainState, ComponentState } from "./reduce/state.ts";

/*
 * When expired content goes (docs/design.md, "Retention contract"). Pure: callers pass `now`.
 * Expiry is per chain: a component split by a Forget can hold an expired chain beside a live one,
 * and only the expired chain's content may go.
 *
 * A chain with a `used` Touch is a keeper, so its content never goes, expired or not: a device that
 * had not seen the Touch can emit an Expire whose cutoff is past it, which the reducer honours.
 */

export const EXPIRE_CONTENT_GRACE_MS = EXPIRED_CONTENT_RETENTION_DAYS * DAY_MS;
export const GONE_UNEXPLAINED_WARN_MS = 7 * DAY_MS;

export interface ExpiredContent {
  readonly opId: OpId; // the version, which is the op that carries its content
  readonly expireOpId: OpId; // the Expire that justifies deleting it
}

/** Wall ms of the chain's qualifying Expire (`chain.expireOpId`), or null when it is not expired. */
export function expiredSince(ops: readonly Op[], chain: ChainState): number | null {
  const expire = chain.expireOpId === null ? undefined : ops.find((op) => op.opId === chain.expireOpId);
  return expire === undefined ? null : decodeHlc(expire.hlc).wallMs;
}

/** Wall ms of the latest of these HLCs, of ops held and not applied; an unreadable one is the latest. */
export function latestHeldMs(hlcs: readonly string[]): number {
  return hlcs.reduce((latest, hlc) => {
    try {
      return Math.max(latest, decodeHlc(hlc).wallMs);
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }, Number.NEGATIVE_INFINITY);
}

/** A held op at or after the Expire's cutoff may be the revival. */
function mayBeRevived(ops: readonly Op[], expireOpId: OpId, heldMs: number): boolean {
  const structure = ops.find((op) => op.opId === expireOpId)?.structure;
  return structure?.type !== "expire/v1" || heldMs >= structure.cutoff;
}

/**
 * The versions, order-key ascending, of every never-used chain whose Expire has stood for the grace
 * period. `heldMs` is `latestHeldMs` of the ops this device holds: a chain one of them may revive
 * is left alone.
 */
export function expiredContent(
  ops: readonly Op[],
  state: ComponentState,
  nowMs: number,
  heldMs: number = Number.NEGATIVE_INFINITY,
): readonly ExpiredContent[] {
  const due = new Map<OpId, OpId>(); // head id -> Expire
  for (const chain of state.chains) {
    const since = chain.touches.used ? null : expiredSince(ops, chain);
    if (since === null || since > nowMs - EXPIRE_CONTENT_GRACE_MS) continue;
    const expireOpId = chain.expireOpId as OpId;
    if (!mayBeRevived(ops, expireOpId, heldMs)) due.set(chain.headId, expireOpId);
  }
  return state.versions.flatMap((version) => {
    const expireOpId = version.headId === null ? undefined : due.get(version.headId);
    return expireOpId === undefined ? [] : [{ opId: version.id, expireOpId }];
  });
}

export function expiredContentOpIds(
  ops: readonly Op[],
  state: ComponentState,
  nowMs: number,
  heldMs?: number,
): readonly OpId[] {
  return expiredContent(ops, state, nowMs, heldMs).map((entry) => entry.opId);
}
