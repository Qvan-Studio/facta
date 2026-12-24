/*
 * Admission of a snapshot upload, decided before its body is read, because the relay holds the whole
 * blob in memory: a plausible signer, a rate token and one of a few slots.
 */
import { RelayError } from "../errors.ts";
import type { PushDeps } from "../services/context.ts";
import { admitClaimedSigner, type SignedRequest } from "./auth.ts";
import type { RateLimiter } from "./rate-limit.ts";

export const UPLOADS_PER_GROUP = 1;
export const UPLOADS_IN_TOTAL = 4;
const BUSY_RETRY_SECONDS = 5;

export interface UploadSlots {
  /** Returns what gives the slot back, or throws 429 when none is free. */
  acquire(group: string): () => void;
}

export function createUploadSlots(): UploadSlots {
  const held = new Map<string, number>();
  let total = 0;
  return {
    acquire(group) {
      const inGroup = held.get(group) ?? 0;
      if (inGroup >= UPLOADS_PER_GROUP || total >= UPLOADS_IN_TOTAL) {
        throw new RelayError("rate-limited", "Too many uploads at once", { retryAfterSeconds: BUSY_RETRY_SECONDS });
      }
      held.set(group, inGroup + 1);
      total += 1;
      return () => {
        total -= 1;
        const left = (held.get(group) ?? 1) - 1;
        if (left === 0) held.delete(group);
        else held.set(group, left);
      };
    },
  };
}

export interface UploadDeps extends PushDeps {
  readonly limiter: RateLimiter;
  readonly uploads: UploadSlots;
}

/*
 * The token is counted apart from the group's signed requests: nothing is proven yet, and somebody
 * who only knows a key of the group must not be able to use up what the group may send.
 */
export function admitUpload(deps: UploadDeps, request: Omit<SignedRequest, "body">): () => void {
  admitClaimedSigner(deps, request);
  const group = request.params.g ?? "";
  const retryAfterSeconds = deps.limiter.take(`upload:${group}`);
  if (retryAfterSeconds !== undefined) throw new RelayError("rate-limited", "Too many requests", { retryAfterSeconds });
  return deps.uploads.acquire(group);
}
