/* A made-up snapshot blob, in the loose shape the relay reads (the real format comes with #35). */
import { b64uEncode } from "@qvan-studio/facta-protocol";
import { seal } from "./seal.ts";
import { opId } from "./signer.ts";
import type { Reply, TestGroup, TestRelay } from "./test-relay.ts";

/** A made-up snapshot id, apart from the op ids tests use. */
export const snapshotId = (n: number): string => opId(0x5000 + n);

export interface SnapshotSpec {
  readonly group: TestGroup;
  readonly n: number;
  readonly producer?: string;
  readonly syncGroupId?: string;
  readonly id?: string;
  /** More manifest fields, which the relay stores but does not read. */
  readonly extra?: Readonly<Record<string, unknown>>;
  /** Stands in for the sealed bundle. */
  readonly bundle?: Uint8Array;
}

export function snapshotBlob(spec: SnapshotSpec): Uint8Array {
  const manifest = {
    v: 1,
    snapshotId: spec.id ?? snapshotId(spec.n),
    syncGroupId: spec.syncGroupId ?? spec.group.id,
    producerDeviceId: spec.producer ?? spec.group.device.publicKey,
    headerCount: spec.n,
    ...spec.extra,
  };
  const bundle = b64uEncode(spec.bundle ?? seal(`made-up bundle ${spec.n}`));
  return Buffer.from(JSON.stringify({ manifest, signature: b64uEncode(new Uint8Array(64).fill(spec.n)), bundle }));
}

/** Bytes of the manifest as the relay stores it. */
export const manifestBytes = (blob: Uint8Array): number =>
  Buffer.byteLength(JSON.stringify((JSON.parse(Buffer.from(blob).toString()) as { manifest: unknown }).manifest));

export const snapshotPath = (group: TestGroup, n: number): string => `${group.path}/snapshots/${snapshotId(n)}`;

export const putSnapshot = (relay: TestRelay, group: TestGroup, n: number, blob = snapshotBlob({ group, n })): Promise<Reply> =>
  relay.send(group.device, "PUT", snapshotPath(group, n), blob);
