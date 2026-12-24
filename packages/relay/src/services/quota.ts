import type { OpHeader } from "@qvan-studio/facta-protocol";
import { RelayError } from "../errors.ts";
import { getGroup } from "../storage/repos/groups.ts";
import type { PushDeps } from "./context.ts";

const QUOTA_RETRY_SECONDS = 3600;
/** Bytes above the quota that only device-remove and recovery-rotate headers may use. */
export const QUOTA_RESERVE_BYTES = 65_536;

/** The ops that take authority away: a full group must still accept them. */
export const isRevocation = (header: OpHeader): boolean =>
  header.trustType === "device-remove" || header.trustType === "recovery-rotate";

export const quotaExceeded = (message: string, opId?: string): RelayError =>
  new RelayError("quota-exceeded", message, {
    retryAfterSeconds: QUOTA_RETRY_SECONDS,
    ...(opId === undefined ? {} : { opId }),
  });

export interface Write {
  readonly bytes: number;
  readonly opId?: string;
  /** How far over the quota this write may go. */
  readonly reserve?: number;
}

/** Refuses a write that would take the group over its storage quota. */
export function assertWithinQuota(deps: PushDeps, group: string, { bytes, opId, reserve = 0 }: Write): void {
  const used = getGroup(deps.db, group)?.bytesUsed ?? 0;
  if (used + bytes <= deps.maxGroupBytes + reserve) return;
  throw quotaExceeded("The group's storage quota is used up", opId);
}
