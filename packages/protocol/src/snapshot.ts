/*
 * The snapshot wire format (README, "Snapshots"): a small manifest the producer signs, and a blob
 * of every header with its sealed structure part. The signature covers the manifest only; the
 * headers are bound by its Merkle root and each structure by its header's `structureHash`.
 * Everything parsed here came from a relay and is untrusted: this checks shape, never trust.
 */
import { z } from "zod";
import { canonicalBytes } from "./canonical.ts";
import { utf8 } from "./encoding.ts";
import { OpHeaderSchema, type OpHeader } from "./header.ts";
import { B64U_RE, deviceId, hlc, sha256Hash, signature, syncGroupId, uuidV7 } from "./schemas/primitives.ts";

/** The client's cap on a blob, the relay's default for an upload. */
export const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;

const SIGNING_TAG = "facta/snapshot/v1";

export interface SnapshotManifest {
  readonly v: 1;
  readonly snapshotId: string; // UUIDv7, also the relay path id
  readonly syncGroupId: string;
  readonly producerDeviceId: string;
  readonly createdHlc: string; // the producer's HLC when it produced it
  readonly frontier: Readonly<Record<string, string>>; // deviceId -> max HLC among the headers
  readonly headerCount: number;
  readonly merkleRoot: string; // b64u(32)
  readonly heads: { readonly sha256: string; readonly size: number }; // of the sealed heads section
}

export interface SnapshotBlob {
  readonly manifest: SnapshotManifest;
  readonly signature: string; // Ed25519 by producerDeviceId's key, b64u(64)
  readonly headers: readonly OpHeader[]; // sorted by order key
  readonly structures: readonly string[]; // b64u ciphertexts, same index as headers
  readonly heads: string; // b64u sealed heads section
}

export interface SnapshotHeadRef {
  readonly opId: string; // the Remember or Revise that created a head version
  readonly contentHash: string;
}

const b64uText = z.string().min(1).regex(B64U_RE);
const count = z.number().int().positive();

export const SnapshotManifestSchema: z.ZodType<SnapshotManifest> = z.strictObject({
  v: z.literal(1),
  snapshotId: uuidV7,
  syncGroupId,
  producerDeviceId: deviceId,
  createdHlc: hlc,
  frontier: z.record(deviceId, hlc),
  headerCount: count,
  merkleRoot: sha256Hash,
  heads: z.strictObject({ sha256: sha256Hash, size: count }),
});

export const SnapshotBlobSchema: z.ZodType<SnapshotBlob> = z.strictObject({
  manifest: SnapshotManifestSchema,
  signature,
  headers: z.array(OpHeaderSchema).min(1),
  structures: z.array(b64uText).min(1),
  heads: b64uText,
});

const HeadsSchema = z.strictObject({
  v: z.literal(1),
  heads: z.array(z.strictObject({ opId: uuidV7, contentHash: sha256Hash })),
});

/** utf8("facta/snapshot/v1") || 0x00 || utf8(JCS(manifest)): the bytes the producer signs. */
export function manifestSigningBytes(manifest: SnapshotManifest): Uint8Array {
  return Uint8Array.from([...utf8(SIGNING_TAG), 0, ...canonicalBytes(manifest)]);
}

export function encodeSnapshot(blob: SnapshotBlob): Uint8Array {
  return utf8(JSON.stringify(blob));
}

function parseJsonBytes(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}

/** Throws on a blob over `maxBytes`, not JSON, or of another shape. */
export function decodeSnapshot(bytes: Uint8Array, maxBytes: number): SnapshotBlob {
  if (bytes.length > maxBytes) throw new Error("snapshot: too large");
  return SnapshotBlobSchema.parse(parseJsonBytes(bytes));
}

/** The heads section's plaintext, sorted by opId; it is sealed before it goes into a blob. */
export function encodeSnapshotHeads(heads: readonly SnapshotHeadRef[]): Uint8Array {
  const sorted = [...heads].sort((a, b) => (a.opId < b.opId ? -1 : a.opId > b.opId ? 1 : 0));
  return utf8(JSON.stringify({ v: 1, heads: sorted }));
}

/** Throws on anything but that shape. */
export function decodeSnapshotHeads(plaintext: Uint8Array): readonly SnapshotHeadRef[] {
  return HeadsSchema.parse(parseJsonBytes(plaintext)).heads;
}
