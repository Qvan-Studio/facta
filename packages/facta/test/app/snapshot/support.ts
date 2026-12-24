import {
  b64uDecode,
  b64uEncode,
  canonicalBytes,
  compareOrderKey,
  decodeSnapshot,
  encodeSnapshot,
  encodeSnapshotHeads,
  decodeSnapshotHeads,
  manifestSigningBytes,
  merkleRoot,
  type OpHeader,
  type SnapshotBlob,
  type SnapshotHeadRef,
  type SnapshotManifest,
} from "@qvan-studio/facta-protocol";
import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import { markIgnoredSeen } from "../../../src/app/snapshot/status.ts";
import { produceSnapshot } from "../../../src/app/snapshot/produce.ts";
import { snapshotDeps } from "../../../src/app/sync/snapshot.ts";
import { createSyncService, type SyncService } from "../../../src/app/sync/index.ts";
import { readHeads, readSyncStatus } from "../../../src/app/sync/status.ts";
import type { BodyPart, Transport } from "../../../src/core/ports/index.ts";
import { advanceFrontier } from "../../../src/core/sync/frontier.ts";
import { enroll, SCOPE, type Replica } from "../sync/replica.ts";

export const DAY_MS = 86_400_000;

export const produce = async (from: Replica) => {
  const made = await produceSnapshot(snapshotDeps(from.deps()));
  if (made === null) throw new Error("no snapshot");
  return made;
};

export const digest = async (of: Replica) => (await readHeads({ store: of.store, crypto: of.crypto })).digest;

export const frontier = async (of: Replica) => of.store.ops.frontier();

/** A new device with the group's keys and nothing else, as pairing (#36) will leave it. */
export async function joined(host: Replica, make: () => Promise<Replica>): Promise<Replica> {
  const peer = await make();
  await enroll(host, peer);
  return peer;
}

/** `markSeen`: as a human `facta status`, which reports what it showed once it has the answer. */
export const statusOf = async (of: Replica, markSeen = false) => {
  const status = await readSyncStatus({
    store: of.store,
    clock: of.clock,
    crypto: of.crypto,
    localDeviceId: of.deviceId,
    relayUrl: "https://relay.example.com",
    mode: "auto",
    loop: { state: "idle", lastPushAt: null, lastPullAt: null, nextAttemptAt: null, lastError: null },
    indexingBacklog: async () => 0,
  });
  if (markSeen) await markIgnoredSeen(of.store, status.ignoredAfterResync.map((entry) => entry.opId));
  return status;
};

export interface Spy {
  readonly transport: Transport;
  /** `${opId}:${part}` of every getBody. */
  readonly bodies: string[];
}

export function spyOn(inner: Transport, over: Partial<Transport> = {}): Spy {
  const bodies: string[] = [];
  const transport: Transport = {
    ...inner,
    getBody: (opId: string, part: BodyPart) => {
      bodies.push(`${opId}:${part}`);
      return inner.getBody(opId, part);
    },
    ...over,
  };
  return { transport, bodies };
}

/** The newest listed blob, decoded. */
export async function latestBlob(of: Replica): Promise<SnapshotBlob> {
  const [listing] = await of.transport.latestSnapshots();
  return decodeSnapshot(await of.transport.getSnapshot(listing!.id), 64_000_000);
}

export const openHeads = (with_: Replica, blob: SnapshotBlob): readonly SnapshotHeadRef[] =>
  decodeSnapshotHeads(
    with_.crypto.open({ opId: blob.manifest.snapshotId, part: "snapshot-heads", blob: b64uDecode(blob.heads)! }),
  );

export interface Parts {
  headers: OpHeader[];
  structures: string[];
  heads: SnapshotHeadRef[];
}

/** A validly signed snapshot of edited parts, as a faulty or hostile producer `by` would make it. */
export function resign(by: Replica, blob: SnapshotBlob, edit: (parts: Parts) => void, manifest: Partial<SnapshotManifest> = {}): SnapshotBlob {
  const parts: Parts = { headers: [...blob.headers], structures: [...blob.structures], heads: [...openHeads(by, blob)] };
  edit(parts);
  const sealed = by.crypto.seal({
    opId: blob.manifest.snapshotId,
    part: "snapshot-heads",
    plaintext: encodeSnapshotHeads(parts.heads),
  });
  const next: SnapshotManifest = {
    ...blob.manifest,
    frontier: advanceFrontier({}, parts.headers),
    headerCount: parts.headers.length,
    merkleRoot: b64uEncode(merkleRoot(parts.headers.map((h) => canonicalBytes(h)))),
    heads: { sha256: by.crypto.hash(sealed), size: sealed.length },
    ...manifest,
  };
  const signature = by.crypto.sign(manifestSigningBytes(next));
  const { headers, structures } = parts;
  return { manifest: next, signature, headers, structures, heads: b64uEncode(sealed) };
}

export const sortHeaders = (headers: readonly OpHeader[]): OpHeader[] => [...headers].sort(compareOrderKey);

/** `inner`, listing and serving these blobs instead of the relay's snapshots. */
export function serving(inner: Transport, blobs: readonly SnapshotBlob[]): Spy {
  return spyOn(inner, {
    latestSnapshots: async () =>
      blobs.map(({ manifest, signature }) => ({ id: manifest.snapshotId, manifest, signature, size: 1 })),
    getSnapshot: async (id) => encodeSnapshot(blobs.find((b) => b.manifest.snapshotId === id)!),
  });
}

export const syncOver = (of: Replica, transport: Transport): SyncService => createSyncService(of.deps(transport));

/** One commit for all of them: for tests about how many there are, not how they were written. */
export async function rememberMany(on: Replica, count: number): Promise<void> {
  const deps = { clock: on.clock, device: { deviceId: on.deviceId, syncGroupId: on.syncGroupId() } };
  const ops = Array.from({ length: count }, (_, i) =>
    buildOp(deps, { type: "remember/v1", createdAt: on.clock.wallMs(), source: "manual" } as const, {
      text: `Made-up note ${i}`,
      scope: SCOPE,
      kind: "fact",
      tags: [],
    }),
  );
  await commitOps(on.store, ops);
}
