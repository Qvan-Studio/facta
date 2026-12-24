import { RelayError } from "../errors.ts";
import { getGroup } from "../storage/repos/groups.ts";
import type { PushDeps } from "./context.ts";

const QUOTA_RETRY_SECONDS = 3600;

/** Refuses a write of `bytes` that would take the group over its storage quota. */
export function assertWithinQuota(deps: PushDeps, group: string, bytes: number, opId?: string): void {
  const used = getGroup(deps.db, group)?.bytesUsed ?? 0;
  if (used + bytes <= deps.maxGroupBytes) return;
  throw new RelayError("quota-exceeded", "The group's storage quota is used up", {
    retryAfterSeconds: QUOTA_RETRY_SECONDS,
    ...(opId === undefined ? {} : { opId }),
  });
}
