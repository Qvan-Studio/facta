import type { OpHeader } from "@qvan-studio/facta-protocol";
import { RelayError } from "../errors.ts";
import { getGroup } from "../storage/repos/groups.ts";
import type { PushDeps } from "./context.ts";

const QUOTA_RETRY_SECONDS = 3600;
/** Bytes above the quota for revoking a device or recovering the group, and nothing else. */
export const QUOTA_RESERVE_BYTES = 65_536;

/** The keys that hold authority in the group just before a header is applied. */
export interface Authority {
  recoveryKey(): string;
  isTrusted(key: string): boolean;
}

/**
 * The ops a full group must still accept: removing a trusted device, and a recovery-rotate or a
 * device-add signed by the current recovery key. Such an op may use the reserve, and so may a
 * key-epoch after it in the same push batch, and the structure body of each of these.
 */
export function opensReserve({ trustType, subjectKey, signerKey }: OpHeader, authority: Authority): boolean {
  if (trustType === "device-remove") return subjectKey !== undefined && authority.isTrusted(subjectKey);
  const byRecovery = trustType === "recovery-rotate" || trustType === "device-add";
  return byRecovery && signerKey === authority.recoveryKey();
}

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
