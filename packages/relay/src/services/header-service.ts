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
import { assertWithinQuota, opensReserve, QUOTA_RESERVE_BYTES } from "./quota.ts";
import { openBatchTrust, type BatchTrust } from "./trust-service.ts";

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

/**
 * A signer other than the author would let one trusted device write under another's id and, with a
 * far-future hlc, block it for good. Only two cases need it: the recovery key signing for a device,
 * and a device-add that introduces its own, so far unknown, author (device reset).
 */
function checkAuthor(trust: BatchTrust, header: OpHeader, newest: string | null): void {
  const { deviceId, signerKey, opId } = header;
  if (signerKey === undefined || signerKey === deviceId || signerKey === trust.recoveryKey()) return;
  const introduces = header.trustType === "device-add" && header.subjectKey === deviceId;
  if (introduces && newest === null && !trust.isTrusted(deviceId)) return;
  throw new RelayError("forbidden", "This signer may not write under that device id", { opId });
}

interface Batch {
  readonly trust: BatchTrust;
  /** An op stored earlier in this batch opened the reserve, so a key-epoch may use it too. */
  readonly reserveOpen: boolean;
  /** How far over the quota a reserved header may go. */
  readonly reserveBytes: number;
}

type Outcome = "duplicate" | "stored" | "opened-reserve";

function pushOne(deps: PushDeps, input: PushInput, header: OpHeader, batch: Batch): Outcome {
  const { trust, reserveOpen, reserveBytes } = batch;
  const { db } = deps;
  const { group } = input;
  const { opId, deviceId, hlc } = header;
  checkOrigin(input, header);
  const json = canonicalize(header);
  const known = getHeaderJson(db, group, opId);
  if (known === json) return "duplicate";
  if (known !== undefined) throw new RelayError("conflict", "Another header has this opId", { opId });
  const newest = newestHlc(db, group, deviceId);
  checkAuthor(trust, header, newest);
  if (newest !== null && hlc <= newest) {
    throw new RelayError("out-of-order", "The hlc is not newer than the device's latest", { opId });
  }
  const opens = opensReserve(header, trust); // asked before apply changes who is trusted
  const reserved = opens || (reserveOpen && header.trustType === "key-epoch");
  if (header.trustType !== undefined) trust.apply(header, reserved);
  else if (!trust.isTrusted(deviceId)) {
    throw new RelayError("forbidden", "The author is not a trusted device", { opId });
  }
  assertWithinQuota(deps, group, { bytes: json.length, opId, reserve: reserved ? reserveBytes : 0 });
  const row = { group, opId, deviceId, hlc, trustType: header.trustType ?? null, structureReserve: reserved && reserveBytes > 0 };
  insertHeader(db, { ...row, json, receivedAtMs: deps.now() });
  addBytesUsed(db, group, json.length); // canonical header JSON is ASCII: characters are bytes
  return opens ? "opened-reserve" : "stored";
}

/** The push rules without a transaction, for a caller that already holds one. */
export function applyHeaders(deps: PushDeps, input: PushInput, reserveBytes = QUOTA_RESERVE_BYTES): PushHeadersResponse {
  const accepted: string[] = [];
  const duplicate: string[] = [];
  const trust = openBatchTrust(deps.db, input.group);
  let reserveOpen = false;
  for (const header of input.headers) {
    const outcome = pushOne(deps, input, header, { trust, reserveOpen, reserveBytes });
    // Group creation gets no reserve, so its key-epoch is an ordinary op, body included.
    reserveOpen ||= reserveBytes > 0 && outcome === "opened-reserve";
    (outcome === "duplicate" ? duplicate : accepted).push(header.opId);
  }
  trust.save();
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
