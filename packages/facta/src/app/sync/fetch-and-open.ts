import type { OpHeader } from "../../core/op/header.ts";
import { parseOpParts } from "../../core/op/schemas.ts";
import { CryptoError, type BodyPart, type Envelope, type SyncHoldReason } from "../../core/ports/index.ts";
import { trustFieldsMatch } from "./trust.ts";
import type { Opened, SyncDeps } from "./types.ts";

/*
 * One verified header to an Op, a hold or a reject. Nothing reads a part before its hash matched
 * the signed header and it decrypted; nothing uses it before it parsed.
 */

type AwaitingError = "missing" | "hash-mismatch" | "gone";

const awaiting = (header: OpHeader, part: BodyPart, lastError: AwaitingError): Opened => ({
  kind: "hold",
  header,
  reason: { kind: "awaiting-body", part, attempts: 1, lastError },
  op: null,
  envelope: null,
});

// Every header here already passed `screen`, so its signer is known and may write as its author.
const reject = (header: OpHeader, why: "invalid-part" | "trust-fields"): Opened => ({
  kind: "reject",
  header,
  why,
  verified: true,
});

const hold = (header: OpHeader, reason: SyncHoldReason, envelope: Envelope): Opened => ({
  kind: "hold",
  header,
  reason,
  op: null,
  envelope,
});

/**
 * `null` for gone content. Throws CryptoError for bytes that are wrong; anything else it throws is
 * a failure of this device (key file, file system) and says nothing about the op.
 */
function read(deps: SyncDeps, header: OpHeader, part: BodyPart, blob: Uint8Array | null): unknown {
  if (blob === null) return null;
  const allowClear = header.trustType === "key-epoch";
  const plaintext = deps.crypto.open({ opId: header.opId, part, blob, allowClear });
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext)) as unknown;
  } catch {
    throw new CryptoError("malformed", "the part is not UTF-8 JSON");
  }
}

/** Opens parts already checked against the header's hashes. No network. */
export function openEnvelope(deps: SyncDeps, envelope: Envelope): Opened {
  const { header, structureCiphertext, contentCiphertext } = envelope;
  let structure: unknown;
  let content: unknown;
  try {
    structure = read(deps, header, "structure", structureCiphertext);
    content = read(deps, header, "content", contentCiphertext);
  } catch (error) {
    // Only the op's own bytes reject it: the caller stops on anything else, as on a transport error.
    if (!(error instanceof CryptoError)) throw error;
    if (error.code === "unknown-epoch") return hold(header, { kind: "unknown-epoch", epochId: error.epochId ?? "" }, envelope);
    return reject(header, "invalid-part");
  }
  const { opId, hlc, deviceId, signerKey } = header;
  const signer = signerKey === undefined || signerKey === deviceId ? {} : { signerKey };
  const parsed = parseOpParts({ opId, hlc, deviceId, ...signer }, structure, content);
  if (!parsed.ok) {
    if (parsed.error !== "unsupported-type") return reject(header, "invalid-part");
    const { type } = structure as { readonly type: string };
    return hold(header, { kind: "unsupported-type", type: type.slice(0, 64) }, envelope);
  }
  if (!trustFieldsMatch(header, parsed.op.structure)) return reject(header, "trust-fields");
  return { kind: "opened", header, op: parsed.op, envelope };
}

/** Fetches both parts. A transport or local failure is thrown on, for the caller to stop at. */
export async function fetchAndOpen(deps: SyncDeps, header: OpHeader): Promise<Opened> {
  const structure = await deps.transport.getBody(header.opId, "structure");
  if (structure.kind !== "ok") return awaiting(header, "structure", structure.kind);
  if (deps.crypto.hash(structure.bytes) !== header.structureHash) return awaiting(header, "structure", "hash-mismatch");
  // A trust op's content is always empty, and a full group has no room for it: it is not asked for.
  if (header.trustType !== undefined) {
    return openEnvelope(deps, { header, structureCiphertext: structure.bytes, contentCiphertext: null });
  }
  const content = await deps.transport.getBody(header.opId, "content");
  if (content.kind === "missing") return awaiting(header, "content", "missing");
  // Gone content is never refetched: the op applies without it, as if dropBody had run. The commit
  // records it until the log explains why it went.
  const bytes = content.kind === "gone" ? null : content.bytes;
  if (bytes !== null && deps.crypto.hash(bytes) !== header.contentHash) return awaiting(header, "content", "hash-mismatch");
  const opened = openEnvelope(deps, { header, structureCiphertext: structure.bytes, contentCiphertext: bytes });
  return content.kind === "gone" && opened.kind !== "reject" ? { ...opened, gone: true } : opened;
}
