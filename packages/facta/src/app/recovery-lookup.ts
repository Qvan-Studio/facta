import { advanceFrontier } from "../core/sync/frontier.ts";
import type { OpHeader } from "../core/op/header.ts";
import type { Frontier } from "../core/op/types.ts";
import type { Crypto, Transport } from "../core/ports/index.ts";
import { trustFromHeaders, type TrustState } from "../core/trust.ts";
import { DeviceCommandError } from "./device-errors.ts";
import { mayWriteAs, signerOf } from "./sync/trust.ts";

/*
 * From a relay's claims to a group this recovery phrase really owns (docs/design.md, "Relay rules").
 * The lookup answer and the headers are only claims. Each signature covers the group id, and only
 * the phrase's owner can sign with its key, so a relay cannot make up a group around the public key
 * it has seen. It can still hide newer headers, as it can from any device.
 */

export interface ProvenGroup {
  readonly syncGroupId: string;
  readonly genesisKey: string;
  readonly trust: TrustState;
  /** The verified trust headers the relay served. */
  readonly headers: readonly OpHeader[];
}

const PAGE_LIMIT = 1000;
const NOT_PROVEN =
  "The relay's data for this group does not check out against this recovery phrase. Nothing was changed.";

const notProven = (): DeviceCommandError => new DeviceCommandError(NOT_PROVEN);

/** Every trust header the relay serves, once each. A page that moves nothing ends it. */
async function trustHeaders(transport: Transport): Promise<readonly OpHeader[]> {
  const found = new Map<string, OpHeader>();
  let since: Frontier = {};
  for (;;) {
    const page = await transport.pullHeaders(since, PAGE_LIMIT);
    for (const header of page.headers) if (header.trustType !== undefined) found.set(header.opId, header);
    const next = advanceFrontier(since, page.headers);
    if (!page.more || Object.keys(next).every((id) => next[id] === since[id])) return [...found.values()];
    since = next;
  }
}

/**
 * The key the group was created with: `recoveryKey` itself, or, after a rotation, the one key whose
 * removal the current one signed.
 */
function genesisOf(headers: readonly OpHeader[], recoveryKey: string): string {
  const proofs = new Set(
    headers.flatMap((h) => (h.trustType === "device-remove" && h.signerKey === recoveryKey ? [h.subjectKey ?? ""] : [])),
  );
  const [only] = proofs;
  if (proofs.size === 1 && only !== undefined) return only;
  const added = headers.some((h) => h.trustType === "device-add" && h.signerKey === recoveryKey);
  if (proofs.size > 1 || !added) throw notProven();
  return recoveryKey;
}

/** Without the headers whose signer may not write under their device id. */
function writable(headers: readonly OpHeader[], genesisKey: string): readonly OpHeader[] {
  const known = new Set(trustFromHeaders(headers, genesisKey).knownSigners);
  const rotatedIn = new Set(
    headers.flatMap((h) => (h.trustType === "recovery-rotate" && known.has(signerOf(h)) ? [h.subjectKey ?? ""] : [])),
  );
  const admission = { recoveryKey: genesisKey, isRotatedIn: (key: string) => rotatedIn.has(key) };
  return headers.filter((header) => mayWriteAs(header, admission));
}

export async function proveGroup(
  transport: Transport,
  crypto: Crypto,
  syncGroupId: string,
  recoveryKey: string,
): Promise<ProvenGroup> {
  const served = await trustHeaders(transport);
  const signed = served.filter((h) => h.syncGroupId === syncGroupId && crypto.verifyHeader(h));
  const genesisKey = genesisOf(signed, recoveryKey);
  const headers = writable(signed, genesisKey);
  const trust = trustFromHeaders(headers, genesisKey);
  if (trust.recoveryKey !== recoveryKey) throw notProven();
  return { syncGroupId, genesisKey, trust, headers };
}
