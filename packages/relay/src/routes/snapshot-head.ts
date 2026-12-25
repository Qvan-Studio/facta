/*
 * What the relay reads of an uploaded snapshot: its manifest and signature, each parsed by itself.
 * The rest of the blob is never parsed; the receiving client verifies it.
 */
import { SnapshotUploadHeadSchema, type SnapshotUploadHead } from "@qvan-studio/facta-protocol";
import { RelayError } from "../errors.ts";
import { findMembers, type Member } from "../json-members.ts";
import { MAX_MANIFEST_BYTES, MAX_MANIFEST_DEPTH } from "../services/snapshot-service.ts";
import { decodeJson, matching } from "./parse.ts";

/** Well past an Ed25519 signature with every character escaped. */
const MAX_SIGNATURE_BYTES = 1_024;

/** Refuses, unparsed, a value too deep or too long to be what it is named. */
function checkSizes(members: ReadonlyMap<string, Member>): void {
  const manifest = members.get("manifest");
  if (manifest !== undefined && manifest.depth > MAX_MANIFEST_DEPTH) {
    throw new RelayError("invalid-request", "The manifest is nested too deeply");
  }
  if (manifest !== undefined && manifest.end - manifest.start > MAX_MANIFEST_BYTES) {
    throw new RelayError("payload-too-large", "The manifest is too large");
  }
  const signature = members.get("signature");
  if (signature !== undefined && signature.end - signature.start > MAX_SIGNATURE_BYTES) {
    throw new RelayError("invalid-request", "The body does not match the request schema");
  }
}

export async function readSnapshotHead(body: Uint8Array): Promise<SnapshotUploadHead> {
  const members = await findMembers(body, ["manifest", "signature"]);
  checkSizes(members);
  const head = [...members].map(([name, { start, end }]) => [name, decodeJson(body.subarray(start, end))] as const);
  return matching(SnapshotUploadHeadSchema, Object.fromEntries(head));
}
