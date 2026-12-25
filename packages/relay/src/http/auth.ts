/*
 * The auth pipeline, after the body was read: signature, id shapes, group and signer, nonce, rate.
 * The nonce is recorded only for a valid signature, so unsigned traffic cannot fill the table.
 * Every authentication failure is the same 401: a stolen group id learns nothing.
 */
import type { IncomingHttpHeaders } from "node:http";
import { readAuthHeaders, syncGroupId, uuidV7, verifyRequestSignature } from "@qvan-studio/facta-protocol";
import { z } from "zod";
import { RelayError } from "../errors.ts";
import type { PushDeps } from "../services/context.ts";
import { useNonce } from "../services/nonce-service.ts";
import { groupsForRecoveryKey } from "../services/recovery-service.ts";
import { loadSigners } from "../services/trust-service.ts";
import type { RateLimiter } from "./rate-limit.ts";

export interface AuthOptions {
  /** The route is under `/v1/groups/:g`: the signer is checked against that group. */
  readonly group: boolean;
  readonly signer: "device" | "device-or-recovery" | "recovery" | "any";
  readonly maxBody: number;
  /** For a group route with a large cap: see `admitUpload`. */
  readonly admitFirst?: boolean;
}

export interface SignedRequest {
  readonly method: string;
  readonly path: string; // exactly as received: the signature covers these characters
  readonly headers: IncomingHttpHeaders;
  readonly body: Uint8Array;
  readonly params: Readonly<Record<string, string>>;
}

const PARAM_SHAPES: Readonly<Record<string, z.ZodType>> = {
  g: syncGroupId,
  opId: uuidV7,
  id: uuidV7, // a snapshot
  part: z.enum(["structure", "content"]),
};

const unauthenticated = (): RelayError => new RelayError("unauthenticated", "Authentication failed");

/** No id is decoded: a percent-encoded or dot id fails its shape and never reaches a path. */
function checkParams(params: SignedRequest["params"]): void {
  for (const [name, value] of Object.entries(params)) {
    if (PARAM_SHAPES[name]?.safeParse(value).success !== true) {
      throw new RelayError("invalid-request", "Malformed id in the path");
    }
  }
}

function checkGroupSigner(deps: PushDeps, group: string, signer: string, required: AuthOptions["signer"]): void {
  const state = loadSigners(deps.db, group);
  const isDevice = state?.trusted.includes(signer) === true;
  const isRecovery = state?.recoveryKey === signer;
  if (!isDevice && !isRecovery) throw unauthenticated();
  // A key that may act in the group, but not on this route.
  if ((required === "device" && !isDevice) || (required === "recovery" && !isRecovery)) {
    throw new RelayError("forbidden", "This key may not do this");
  }
}

/*
 * Runs before a large body is read: the auth headers must be complete, well formed and current, and
 * name a key of the group. It proves nothing: `authenticate` still checks everything.
 */
export function admitClaimedSigner(deps: PushDeps, request: Omit<SignedRequest, "body">): void {
  const head = readAuthHeaders({ ...request, nowMs: deps.now() });
  if (!head.ok) throw unauthenticated();
  const state = loadSigners(deps.db, request.params.g ?? "");
  const known = state?.recoveryKey === head.signer || state?.trusted.includes(head.signer) === true;
  if (!known) throw unauthenticated();
}

export function authenticate(
  deps: PushDeps,
  limiter: RateLimiter,
  request: SignedRequest,
  options: AuthOptions,
): { signer: string } {
  const verdict = verifyRequestSignature({ ...request, nowMs: deps.now() });
  if (!verdict.ok) throw unauthenticated();
  checkParams(request.params);
  const group = options.group ? (request.params.g ?? "") : undefined;
  if (group !== undefined) checkGroupSigner(deps, group, verdict.signer, options.signer);
  // Without a group, "recovery" means the current recovery key of some group.
  else if (options.signer === "recovery" && groupsForRecoveryKey(deps.db, verdict.signer).length === 0) {
    throw unauthenticated();
  }
  if (!useNonce(deps.db, verdict.signer, verdict.nonce, verdict.timestamp)) throw unauthenticated();
  const retryAfterSeconds = limiter.take(group === undefined ? `key:${verdict.signer}` : `group:${group}`);
  if (retryAfterSeconds !== undefined) throw new RelayError("rate-limited", "Too many requests", { retryAfterSeconds });
  return { signer: verdict.signer };
}
