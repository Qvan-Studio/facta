import {
  b64uDecode,
  b64uEncode,
  canonicalBytes,
  decodeSnapshotHeads,
  manifestSigningBytes,
  merkleLeaf,
  merkleRootOfLeaves,
  replayTrust,
  type OpHeader,
  type SnapshotBlob,
  type TrustState,
} from "@qvan-studio/facta-protocol";
import { compareOrderKey } from "../../core/op/order.ts";
import { CryptoError, type Crypto, type OpenInput, type SnapshotListing } from "../../core/ports/index.ts";
import { advanceFrontier } from "../../core/sync/frontier.ts";
import { breathe } from "./state.ts";
import type { SnapshotRejection, VerifiedSnapshot } from "./types.ts";

/*
 * Every check a snapshot passes before any of it is applied, cheap ones first. The blob is what a
 * relay said, signed by a device that may since have been removed. `decodeSnapshot` has already
 * checked its shape.
 */

export interface VerifyContext {
  readonly crypto: Pick<Crypto, "hash" | "verify" | "verifyHeader" | "open">;
  readonly syncGroupId: string;
  /** The recovery signing key this device holds: the root the trust list is rebuilt from. */
  readonly recoveryKey: string;
  /** Whether what this replica has already applied says the key was removed. */
  readonly isRemoved: (deviceId: string) => boolean;
}

type Check = SnapshotRejection | null;

/** This device cannot check the snapshot, which says nothing against it. */
export interface Deferred {
  readonly deferred: "unknown-epoch" | "key-failure";
}

function checkShape({ manifest, headers, structures }: SnapshotBlob, ctx: VerifyContext): Check {
  if (manifest.syncGroupId !== ctx.syncGroupId || headers.some((h) => h.syncGroupId !== ctx.syncGroupId)) {
    return "wrong-group";
  }
  if (manifest.headerCount !== headers.length || structures.length !== headers.length) return "header-count";
  const ids = new Set(headers.map((h) => h.opId));
  const ascending = headers.every((h, i) => i === 0 || compareOrderKey(headers[i - 1] as OpHeader, h) < 0);
  return ids.size === headers.length && ascending ? null : "order";
}

/** What the listing alone shows, before anything is downloaded. */
export function checkListing({ manifest, signature }: SnapshotListing, ctx: VerifyContext): Check {
  if (manifest.syncGroupId !== ctx.syncGroupId) return "wrong-group";
  if (ctx.isRemoved(manifest.producerDeviceId)) return "producer-untrusted";
  const signed = ctx.crypto.verify(signature, manifestSigningBytes(manifest), manifest.producerDeviceId);
  return signed ? null : "manifest-signature";
}

function checkProducer({ manifest, signature }: SnapshotBlob, trust: TrustState, ctx: VerifyContext): Check {
  const producer = manifest.producerDeviceId;
  if (!trust.trusted.includes(producer) || ctx.isRemoved(producer)) return "producer-untrusted";
  return ctx.crypto.verify(signature, manifestSigningBytes(manifest), producer) ? null : "manifest-signature";
}

async function checkDigests({ manifest, headers }: SnapshotBlob): Promise<Check> {
  const leaves: Uint8Array[] = [];
  for (const [index, header] of headers.entries()) {
    await breathe(index);
    leaves.push(merkleLeaf(canonicalBytes(header)));
  }
  if (b64uEncode(merkleRootOfLeaves(leaves)) !== manifest.merkleRoot) return "merkle-root";
  const frontier = advanceFrontier({}, headers);
  const devices = Object.keys(frontier);
  const same =
    devices.length === Object.keys(manifest.frontier).length &&
    devices.every((id) => manifest.frontier[id] === frontier[id]);
  return same ? null : "frontier";
}

/** `mayWriteAs` of app/sync/trust.ts, over the blob's own headers. */
function writerRule(headers: readonly OpHeader[], known: ReadonlySet<string>, recoveryKey: string) {
  const rotatedIn = new Set(
    headers.flatMap(({ trustType, subjectKey, signerKey, deviceId }) =>
      trustType === "recovery-rotate" && known.has(signerKey ?? deviceId) ? [subjectKey] : [],
    ),
  );
  return ({ deviceId, signerKey, trustType, subjectKey }: OpHeader): boolean => {
    if (signerKey === undefined || signerKey === deviceId || signerKey === recoveryKey) return true;
    if (trustType === "device-add" && subjectKey === deviceId) return true;
    return trustType === "device-remove" && rotatedIn.has(signerKey);
  };
}

/** Signed, by a key the trust replay knows and that may write under the header's device id. */
async function checkSignatures({ headers }: SnapshotBlob, trust: TrustState, ctx: VerifyContext): Promise<Check> {
  const known = new Set(trust.knownSigners);
  const mayWrite = writerRule(headers, known, ctx.recoveryKey);
  for (const [index, header] of headers.entries()) {
    await breathe(index);
    const signer = header.signerKey ?? header.deviceId;
    if (!mayWrite(header) || !known.has(signer) || !ctx.crypto.verifyHeader(header)) return "header-signature";
  }
  return null;
}

async function checkStructures(blob: SnapshotBlob, ctx: VerifyContext): Promise<VerifiedSnapshot["entries"] | null> {
  const entries: { header: OpHeader; structure: Uint8Array }[] = [];
  for (const [index, header] of blob.headers.entries()) {
    await breathe(index);
    const structure = b64uDecode(blob.structures[index] as string);
    if (structure === undefined || ctx.crypto.hash(structure) !== header.structureHash) return null;
    entries.push({ header, structure });
  }
  return entries;
}

/** The section's plaintext, or why it is not to be had. */
function openHeads(input: OpenInput, ctx: VerifyContext): Uint8Array | SnapshotRejection | Deferred {
  try {
    return ctx.crypto.open(input);
  } catch (error) {
    // Anything but a CryptoError is this device's key file or file system.
    if (!(error instanceof CryptoError)) return { deferred: "key-failure" };
    return error.code === "unknown-epoch" ? { deferred: "unknown-epoch" } : "heads-section";
  }
}

/** The heads section: its hash, then what it says, against the included headers. */
function checkHeads(
  { manifest, headers, heads }: SnapshotBlob,
  ctx: VerifyContext,
): ReadonlySet<string> | SnapshotRejection | Deferred {
  const sealed = b64uDecode(heads);
  if (sealed === undefined || sealed.length !== manifest.heads.size) return "heads-hash";
  if (ctx.crypto.hash(sealed) !== manifest.heads.sha256) return "heads-hash";
  const plaintext = openHeads({ opId: manifest.snapshotId, part: "snapshot-heads", blob: sealed }, ctx);
  if (typeof plaintext === "string" || "deferred" in plaintext) return plaintext;
  let refs: ReturnType<typeof decodeSnapshotHeads>;
  try {
    refs = decodeSnapshotHeads(plaintext);
  } catch {
    return "heads-section";
  }
  const byId = new Map(headers.map((h) => [h.opId, h.contentHash]));
  if (refs.some((ref) => byId.get(ref.opId) !== ref.contentHash)) return "head-reference";
  return new Set(refs.map((ref) => ref.opId));
}

export async function verifySnapshot(
  blob: SnapshotBlob,
  ctx: VerifyContext,
): Promise<VerifiedSnapshot | { readonly rejected: SnapshotRejection } | Deferred> {
  const reject = (rejected: SnapshotRejection) => ({ rejected });
  const shape = checkShape(blob, ctx);
  if (shape !== null) return reject(shape);
  // Signatures are checked below: any failure there rejects the whole snapshot, this list included.
  const trust = replayTrust({ recoveryKey: ctx.recoveryKey }, blob.headers);
  const producer = checkProducer(blob, trust, ctx);
  if (producer !== null) return reject(producer);
  const failed = (await checkDigests(blob)) ?? (await checkSignatures(blob, trust, ctx));
  if (failed !== null) return reject(failed);
  const entries = await checkStructures(blob, ctx);
  if (entries === null) return reject("structure-hash");
  const heads = checkHeads(blob, ctx);
  if (typeof heads === "string") return reject(heads);
  return "deferred" in heads ? heads : { manifest: blob.manifest, entries, heads };
}
