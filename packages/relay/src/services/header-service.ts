/*
 * The append-only header index: push rules and frontier queries. A batch is one transaction, so
 * the first header that breaks a rule rolls all of it back.
 */
import {
  canonicalize,
  compareOrderKey,
  DEFAULT_PAGE_LIMIT,
  verifyHeaderSignature,
  type HeadersPage,
  type HeadersQuery,
  type OpHeader,
  type PushHeadersResponse,
} from "@qvan-studio/facta-protocol";
import { RelayError } from "../errors.ts";
import { transaction, type SqliteDriver } from "../storage/driver.ts";
import { addBytesUsed } from "../storage/repos/groups.ts";
import { getHeaderJson, insertHeader, listDeviceIds, listHeaderJsonAfter, newestHlc } from "../storage/repos/headers.ts";
import type { PushDeps } from "./context.ts";
import { assertWithinQuota } from "./quota.ts";
import { applyTrustHeader, isTrustedDevice } from "./trust-service.ts";

export interface PushInput {
  readonly group: string;
  readonly signer: string; // the authenticated request signer
  readonly headers: readonly OpHeader[];
}

function checkOrigin({ group, signer }: PushInput, header: OpHeader): void {
  const { opId } = header;
  if (header.syncGroupId !== group || !verifyHeaderSignature(header)) {
    throw new RelayError("invalid-request", "A header is for another group or its signature is wrong", { opId });
  }
  // A device pushes its own ops; a recovery or an old device key pushes the device-add it signed.
  if (signer !== header.deviceId && signer !== header.signerKey) {
    throw new RelayError("forbidden", "The request signer neither wrote nor signed this header", { opId });
  }
}

/** True when the header is new and stored, false when it was already there. */
function pushOne(deps: PushDeps, input: PushInput, header: OpHeader): boolean {
  const { db } = deps;
  const { group } = input;
  const { opId, deviceId, hlc } = header;
  checkOrigin(input, header);
  const json = canonicalize(header);
  const known = getHeaderJson(db, group, opId);
  if (known === json) return false;
  if (known !== undefined) throw new RelayError("conflict", "Another header has this opId", { opId });
  const newest = newestHlc(db, group, deviceId);
  if (newest !== null && hlc <= newest) {
    throw new RelayError("out-of-order", "The hlc is not newer than the device's latest", { opId });
  }
  if (header.trustType !== undefined) applyTrustHeader(db, group, header);
  else if (!isTrustedDevice(db, group, deviceId)) {
    throw new RelayError("forbidden", "The author is not a trusted device", { opId });
  }
  assertWithinQuota(deps, group, json.length, opId);
  insertHeader(db, { group, opId, deviceId, hlc, trustType: header.trustType ?? null, json, receivedAtMs: deps.now() });
  addBytesUsed(db, group, json.length); // canonical header JSON is ASCII: characters are bytes
  return true;
}

/** The push rules without a transaction, for a caller that already holds one. */
export function applyHeaders(deps: PushDeps, input: PushInput): PushHeadersResponse {
  const accepted: string[] = [];
  const duplicate: string[] = [];
  for (const header of input.headers) (pushOne(deps, input, header) ? accepted : duplicate).push(header.opId);
  return { accepted, duplicate };
}

export function pushHeaders(deps: PushDeps, input: PushInput): PushHeadersResponse {
  return transaction(deps.db, () => applyHeaders(deps, input));
}

/** Everything after the client's per-device frontier, merged in order-key order. */
export function queryHeaders(db: SqliteDriver, group: string, query: HeadersQuery): HeadersPage {
  const limit = query.limit ?? DEFAULT_PAGE_LIMIT;
  const found = listDeviceIds(db, group)
    .flatMap((id) => listHeaderJsonAfter(db, group, id, Object.hasOwn(query.since, id) ? (query.since[id] ?? "") : "", limit + 1))
    .map((json) => JSON.parse(json) as OpHeader)
    .sort(compareOrderKey);
  return { headers: found.slice(0, limit), more: found.length > limit };
}
