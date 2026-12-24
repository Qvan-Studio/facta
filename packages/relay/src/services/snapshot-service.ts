/*
 * The two newest snapshots of a group. The relay reads only the ids and the signature from a blob:
 * it verifies neither the signature nor the Merkle root, which the receiving device does.
 */
import type { FileHandle } from "node:fs/promises";
import { MAX_LATEST_SNAPSHOTS, type LatestSnapshotsResponse, type SnapshotUploadHead } from "@qvan-studio/facta-protocol";
import { RelayError } from "../errors.ts";
import { transaction, type SqliteDriver } from "../storage/driver.ts";
import { addBytesUsed } from "../storage/repos/groups.ts";
import { deleteSnapshot, getSnapshot, insertSnapshot, listSnapshotSizes, listSnapshots } from "../storage/repos/snapshots.ts";
import type { SnapshotName } from "../storage/snapshot-files.ts";
import type { RelayContext } from "./context.ts";
import { assertWithinQuota, type Write } from "./quota.ts";

/*
 * The manifest is stored beside the blob and every listing sends it whole, so it has limits of its
 * own, fixed and checked before anything is stored. Both are far above what a snapshot needs: its
 * deepest field is a map in the manifest, and 64 KiB holds a frontier of about 1,000 devices.
 */
export const MAX_MANIFEST_BYTES = 65_536;
/** Objects and arrays inside one another, the manifest itself being the first. */
export const MAX_MANIFEST_DEPTH = 8;

export interface SnapshotUpload extends SnapshotName {
  readonly signer: string; // the authenticated request signer, a trusted device
  readonly head: SnapshotUploadHead;
  readonly bytes: Uint8Array; // the whole blob
}

function checkHead({ group, id, signer, head }: SnapshotUpload): void {
  if (head.manifest.snapshotId !== id || head.manifest.syncGroupId !== group) {
    throw new RelayError("invalid-request", "The manifest is for another snapshot or group");
  }
  if (head.manifest.producerDeviceId !== signer) {
    throw new RelayError("forbidden", "Only the producing device may upload its snapshot");
  }
}

function assertNew(db: SqliteDriver, name: SnapshotName): void {
  if (getSnapshot(db, name) !== undefined) throw new RelayError("conflict", "The snapshot already exists");
}

/** What the upload adds once the snapshots it pushes out are gone. */
function netWrite(db: SqliteDriver, group: string, bytes: number): Write {
  const freed = listSnapshotSizes(db, group)
    .slice(MAX_LATEST_SNAPSHOTS - 1)
    .reduce((sum, row) => sum + row.bytes, 0);
  return { bytes: Math.max(0, bytes - freed) };
}

/** Drops all but the newest rows and returns their ids. Call inside the upload's transaction. */
function evictOld(db: SqliteDriver, group: string): string[] {
  return listSnapshotSizes(db, group)
    .slice(MAX_LATEST_SNAPSHOTS)
    .map(({ id, bytes }) => {
      deleteSnapshot(db, { group, id });
      addBytesUsed(db, group, -bytes);
      return id;
    });
}

/** Stops `levels` down, so it cannot overflow the stack, whatever was sent. */
function isNestedPast(value: unknown, levels: number): boolean {
  if (typeof value !== "object" || value === null) return false;
  return levels === 0 || Object.values(value).some((each) => isNestedPast(each, levels - 1));
}

/** The manifest as it is stored, or the error for one that is too deep or too long. */
function manifestJsonOf({ manifest }: SnapshotUploadHead): string {
  if (isNestedPast(manifest, MAX_MANIFEST_DEPTH)) {
    throw new RelayError("invalid-request", "The manifest is nested too deeply");
  }
  const json = JSON.stringify(manifest);
  if (Buffer.byteLength(json) > MAX_MANIFEST_BYTES) {
    throw new RelayError("payload-too-large", "The manifest is too large");
  }
  return json;
}

/** What a snapshot counts against the quota. */
const storedBytes = (upload: SnapshotUpload, manifestJson: string): number =>
  upload.bytes.length + Buffer.byteLength(manifestJson);

function commit(context: RelayContext, upload: SnapshotUpload, manifestJson: string, temp: string): string[] {
  const { db, snapshots } = context;
  const { group, id, head, bytes } = upload;
  const added = storedBytes(upload, manifestJson);
  // Checked again: another upload may have run while the file was written.
  return transaction(db, () => {
    assertNew(db, upload);
    assertWithinQuota(context, group, netWrite(db, group, added));
    snapshots.publish(temp, upload);
    const row = { group, id, manifestJson, signature: head.signature, size: bytes.length };
    insertSnapshot(db, { ...row, createdAtMs: context.now() });
    addBytesUsed(db, group, added);
    return evictOld(db, group);
  });
}

export async function putSnapshot(context: RelayContext, upload: SnapshotUpload): Promise<void> {
  const { db, blobs, snapshots } = context;
  const { group, bytes } = upload;
  checkHead(upload);
  const manifestJson = manifestJsonOf(upload.head);
  assertNew(db, upload);
  assertWithinQuota(context, group, netWrite(db, group, storedBytes(upload, manifestJson)));
  const temp = await blobs.writeTemp(bytes);
  try {
    // No await between the commit and the unlinks; a crash there leaves files for the sweep.
    for (const id of commit(context, upload, manifestJson, temp)) snapshots.remove({ group, id });
  } finally {
    await blobs.discard(temp);
  }
}

export function latestSnapshots(db: SqliteDriver, group: string): LatestSnapshotsResponse {
  const snapshots = listSnapshots(db, group).map(({ id, manifestJson, signature, size }) => ({
    id,
    manifest: JSON.parse(manifestJson) as Record<string, unknown>,
    signature,
    size,
  }));
  return { snapshots };
}

export async function openSnapshot(context: RelayContext, name: SnapshotName): Promise<{ size: number; file: FileHandle }> {
  const missing = (): RelayError => new RelayError("not-found", "No such snapshot");
  const row = getSnapshot(context.db, name);
  if (row === undefined) throw missing();
  try {
    return { size: row.size, file: await context.snapshots.open(name) };
  } catch (error) {
    // A newer upload may have pushed it out since the row was read.
    if (getSnapshot(context.db, name) === undefined) throw missing();
    throw error;
  }
}
