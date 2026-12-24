/*
 * The two newest snapshots of a group. The relay reads only the ids and the signature from a blob:
 * it verifies neither the signature nor the Merkle root, which the receiving device does.
 */
import type { FileHandle } from "node:fs/promises";
import { MAX_LATEST_SNAPSHOTS, type LatestSnapshotsResponse, type SnapshotUploadHead } from "@qvan-studio/facta-protocol";
import { RelayError } from "../errors.ts";
import { transaction, type SqliteDriver } from "../storage/driver.ts";
import { addBytesUsed } from "../storage/repos/groups.ts";
import { deleteSnapshot, getSnapshot, insertSnapshot, listSnapshots } from "../storage/repos/snapshots.ts";
import type { SnapshotName } from "../storage/snapshot-files.ts";
import type { RelayContext } from "./context.ts";
import { assertWithinQuota, type Write } from "./quota.ts";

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
function netWrite(db: SqliteDriver, group: string, size: number): Write {
  const freed = listSnapshots(db, group)
    .slice(MAX_LATEST_SNAPSHOTS - 1)
    .reduce((sum, row) => sum + row.size, 0);
  return { bytes: Math.max(0, size - freed) };
}

/** Drops all but the newest rows and returns their ids. Call inside the upload's transaction. */
function evictOld(db: SqliteDriver, group: string): string[] {
  return listSnapshots(db, group)
    .slice(MAX_LATEST_SNAPSHOTS)
    .map(({ id, size }) => {
      deleteSnapshot(db, { group, id });
      addBytesUsed(db, group, -size);
      return id;
    });
}

/** JSON.parse takes any depth, JSON.stringify does not: that manifest is the sender's fault. */
function manifestJsonOf({ manifest }: SnapshotUploadHead): string {
  try {
    return JSON.stringify(manifest);
  } catch {
    throw new RelayError("invalid-request", "The manifest is nested too deeply");
  }
}

function commit(context: RelayContext, upload: SnapshotUpload, temp: string): string[] {
  const { db, snapshots } = context;
  const { group, id, head, bytes } = upload;
  // Checked again: another upload may have run while the file was written.
  return transaction(db, () => {
    assertNew(db, upload);
    assertWithinQuota(context, group, netWrite(db, group, bytes.length));
    const manifestJson = manifestJsonOf(head);
    snapshots.publish(temp, upload);
    const row = { group, id, manifestJson, signature: head.signature, size: bytes.length };
    insertSnapshot(db, { ...row, createdAtMs: context.now() });
    addBytesUsed(db, group, bytes.length);
    return evictOld(db, group);
  });
}

export async function putSnapshot(context: RelayContext, upload: SnapshotUpload): Promise<void> {
  const { db, blobs, snapshots } = context;
  const { group, bytes } = upload;
  checkHead(upload);
  assertNew(db, upload);
  assertWithinQuota(context, group, netWrite(db, group, bytes.length));
  const temp = await blobs.writeTemp(bytes);
  try {
    // No await between the commit and the unlinks; a crash there leaves files for the sweep.
    for (const id of commit(context, upload, temp)) snapshots.remove({ group, id });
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
