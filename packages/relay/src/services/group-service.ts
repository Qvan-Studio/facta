/*
 * Group creation: trust on first use. The genesis names the recovery key and is signed by it, the
 * first device-add is signed by it too, and the request is signed by the device that add trusts.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
  canonicalize,
  replayTrust,
  verifyHeaderSignature,
  verifyObjectSignature,
  type CreateGroupRequest,
  type CreateGroupResponse,
} from "@qvan-studio/facta-protocol";
import { RelayError } from "../errors.ts";
import { transaction } from "../storage/driver.ts";
import { countGroups, getGroup, insertGroup } from "../storage/repos/groups.ts";
import type { RelayContext } from "./context.ts";
import { applyHeaders } from "./header-service.ts";

export interface CreateGroupInput {
  readonly signer: string;
  readonly createToken: string | undefined; // the facta-create-token header
  readonly request: CreateGroupRequest;
}

const invalid = (message: string): RelayError => new RelayError("invalid-request", message);

function checkRequest({ signer, request }: CreateGroupInput): void {
  const { genesis, headers } = request;
  if (!verifyObjectSignature(genesis, genesis.recoverySignKey)) throw invalid("The genesis signature is wrong");
  for (const header of headers) {
    const ofThisGroup = header.syncGroupId === genesis.syncGroupId && header.trustType !== undefined;
    if (!ofThisGroup || !verifyHeaderSignature(header)) throw invalid("Only signed trust headers of this group are allowed");
  }
  const state = replayTrust({ recoveryKey: genesis.recoverySignKey }, headers);
  if (state.ignored.length > 0) throw invalid("A header is signed by a key with no authority");
  const addsSigner = headers.some(
    (h) => h.trustType === "device-add" && h.signerKey === genesis.recoverySignKey && h.subjectKey === signer,
  );
  if (!addsSigner || !state.trusted.includes(signer)) {
    throw new RelayError("unauthenticated", "Authentication failed");
  }
}

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();

/** Digests, so the comparison takes the same time for any length. */
const tokenMatches = (expected: string, given: string | undefined): boolean =>
  given !== undefined && timingSafeEqual(digest(expected), digest(given));

export function createGroup(context: RelayContext, input: CreateGroupInput): CreateGroupResponse {
  checkRequest(input);
  if (context.createToken !== undefined && !tokenMatches(context.createToken, input.createToken)) {
    throw new RelayError("forbidden", "A valid create token is required");
  }
  const { genesis, headers } = input.request;
  const { syncGroupId } = genesis;
  return transaction(context.db, () => {
    if (getGroup(context.db, syncGroupId) !== undefined) throw new RelayError("conflict", "The group already exists");
    if (countGroups(context.db) >= context.maxGroups) throw new RelayError("forbidden", "The relay is full");
    insertGroup(context.db, {
      id: syncGroupId,
      genesisJson: canonicalize(genesis),
      recoveryKey: genesis.recoverySignKey,
      createdAtMs: context.now(),
    });
    // No reserve: it is for a full group to revoke or recover, not for a new one to start over quota.
    applyHeaders(context, { group: syncGroupId, signer: input.signer, headers }, 0);
    return { syncGroupId };
  });
}
