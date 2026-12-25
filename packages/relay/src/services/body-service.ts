/*
 * Body blobs and deleteBodies. A body is stored only when it matches the hash in its signed header,
 * content is removed only on request, and a removed part stays refused.
 */
import type { FileHandle } from "node:fs/promises";
import { bodySha256, type DeleteBodiesResponse, type OpHeader } from "@qvan-studio/facta-protocol";
import { RelayError } from "../errors.ts";
import type { BlobName } from "../storage/blob-files.ts";
import { transaction, type SqliteDriver } from "../storage/driver.ts";
import { getBodyRow, insertBodyRow, markBodyGone } from "../storage/repos/bodies.ts";
import { addBytesUsed } from "../storage/repos/groups.ts";
import { getHeaderJson, hasStructureReserve } from "../storage/repos/headers.ts";
import type { RelayContext } from "./context.ts";
import { assertWithinQuota, QUOTA_RESERVE_BYTES, type Write } from "./quota.ts";

const gone = (): RelayError => new RelayError("gone", "This body was deleted");

function findHeader(db: SqliteDriver, group: string, opId: string): OpHeader | undefined {
  const json = getHeaderJson(db, group, opId);
  return json === undefined ? undefined : (JSON.parse(json) as OpHeader);
}

const hashOf = (header: OpHeader, part: BlobName["part"]): string =>
  part === "structure" ? header.structureHash : header.contentHash;

/** True when an identical body is already there. */
function alreadyStored(db: SqliteDriver, name: BlobName): boolean {
  const row = getBodyRow(db, name);
  if (row?.state === "gone") throw gone();
  return row !== undefined;
}

/** Only the structure of an op accepted through the reserve may go over the quota. */
function bodyWrite(db: SqliteDriver, { group, opId, part }: BlobName, bytes: number): Write {
  const reserved = part === "structure" && hasStructureReserve(db, group, opId);
  return { bytes, reserve: reserved ? QUOTA_RESERVE_BYTES : 0 };
}

export async function putBody(context: RelayContext, name: BlobName, bytes: Uint8Array): Promise<{ stored: boolean }> {
  const { db, blobs } = context;
  const header = findHeader(db, name.group, name.opId);
  if (header === undefined) throw new RelayError("not-found", "No header has this opId");
  const sha256 = bodySha256(bytes);
  if (sha256 !== hashOf(header, name.part)) throw new RelayError("hash-mismatch", "The body does not match its header");
  if (alreadyStored(db, name)) return { stored: false };
  const write = bodyWrite(db, name, bytes.length);
  assertWithinQuota(context, name.group, write);
  const temp = await blobs.writeTemp(bytes);
  try {
    // Checked again: another upload or a delete may have run while the file was written.
    return transaction(db, () => {
      if (alreadyStored(db, name)) return { stored: false };
      assertWithinQuota(context, name.group, write);
      blobs.publish(temp, name);
      insertBodyRow(db, name, { state: "present", sha256, size: bytes.length });
      addBytesUsed(db, name.group, bytes.length);
      return { stored: true };
    });
  } finally {
    await blobs.discard(temp);
  }
}

export async function openBody(context: RelayContext, name: BlobName): Promise<{ size: number; file: FileHandle }> {
  const row = getBodyRow(context.db, name);
  if (row?.state === "gone") throw gone();
  if (row === undefined) {
    if (findHeader(context.db, name.group, name.opId) === undefined) {
      throw new RelayError("not-found", "No header has this opId");
    }
    throw new RelayError("not-uploaded", "This body was never uploaded");
  }
  try {
    return { size: row.size, file: await context.blobs.open(name) };
  } catch (error) {
    // A delete may have removed the file since the row was read.
    if (getBodyRow(context.db, name)?.state === "gone") throw gone();
    throw error;
  }
}

/** Marks one content part gone; a part never uploaded gets a `gone` row so a later upload is refused. */
function dropContent(db: SqliteDriver, group: string, opId: string): keyof DeleteBodiesResponse {
  const header = findHeader(db, group, opId);
  if (header === undefined) return "unknown";
  const name: BlobName = { group, opId, part: "content" };
  const row = getBodyRow(db, name);
  if (row?.state === "gone") return "alreadyGone";
  if (row === undefined) insertBodyRow(db, name, { state: "gone", sha256: header.contentHash, size: 0 });
  else {
    markBodyGone(db, name);
    addBytesUsed(db, group, -row.size);
  }
  return "deleted";
}

/** Commits first, then unlinks: a crash in between leaves files the startup sweep removes. */
export async function deleteBodies(context: RelayContext, group: string, opIds: readonly string[]): Promise<DeleteBodiesResponse> {
  const result = transaction(context.db, () => {
    const outcome: DeleteBodiesResponse = { deleted: [], alreadyGone: [], unknown: [] };
    for (const opId of opIds) outcome[dropContent(context.db, group, opId)].push(opId);
    return outcome;
  });
  // alreadyGone too: a retry then removes a file an earlier unlink could not.
  const files = [...result.deleted, ...result.alreadyGone];
  await Promise.all(files.map((opId) => context.blobs.remove({ group, opId, part: "content" })));
  return result;
}
