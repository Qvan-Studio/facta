import type { OpHeader } from "../../core/op/header.ts";
import type { PendingEntry } from "../../core/ports/index.ts";
import type { Run } from "./classify.ts";
import { mayWriteAs, signerOf } from "./trust.ts";
import type { Outcome, SyncDeps } from "./types.ts";

/* The checks a header must pass before any of its bodies are asked for. */

export interface Screening {
  readonly run: Run;
  /** Held ops by opId, as stored when the page started. */
  readonly pending: ReadonlyMap<string, PendingEntry>;
  /** The headers already taken from this pull, by opId. */
  readonly seen: Map<string, Taken>;
}

export interface Taken {
  readonly signature: string;
  readonly known: boolean; // its signer was known when it was screened
}

const reject = (header: OpHeader, why: "bad-signature" | "wrong-group" | "trust-fields" | "conflict"): Outcome => ({
  kind: "reject",
  header,
  why,
  verified: false,
});

/** The reject for a signer that may not write under the header's device id. */
export const forbidden = (header: OpHeader): Outcome => reject(header, "trust-fields");

/** Another header under an opId that is already held or taken: the first one stays. */
function collides(screening: Screening, header: OpHeader, known: boolean): boolean {
  const seen = screening.seen.get(header.opId);
  // Anyone can sign under a new key, so a stranger's header never blocks a known signer's.
  if (seen !== undefined && (seen.known || !known)) return seen.signature !== header.signature;
  const held = screening.pending.get(header.opId);
  if (held === undefined || held.header.signature === header.signature) return false;
  return !(held.reason.kind === "unknown-signer" && known);
}

/** An outcome that settles the header, or null when its bodies are to be fetched. */
export async function screen(deps: SyncDeps, screening: Screening, header: OpHeader): Promise<Outcome | null> {
  if (header.syncGroupId !== deps.currentSyncGroupId()) return reject(header, "wrong-group");
  if ((await deps.store.ops.header(header.opId)) !== null) return { kind: "skip", header, verified: false };
  if (!deps.crypto.verifyHeader(header)) return reject(header, "bad-signature");
  const { admission } = screening.run;
  const known = admission.isKnown(signerOf(header));
  // Asked of known signers only: the RecoveryRotate that admits one may still be on its way, and a
  // reject is final.
  if (known && !mayWriteAs(header, admission)) return forbidden(header);
  if (screening.seen.get(header.opId)?.signature === header.signature) return { kind: "skip", header, verified: known };
  if (collides(screening, header, known)) return reject(header, "conflict");
  screening.seen.set(header.opId, { signature: header.signature, known });
  if (known) return null;
  return { kind: "hold", header, reason: { kind: "unknown-signer" }, op: null, envelope: null };
}

/**
 * A stranger's header held under an opId that a known signer's header of this pull also uses. Trust
 * headers are screened first, so this is only settled once the whole page has been.
 */
export function outranked(screening: Screening, outcome: Outcome): Outcome {
  if (outcome.kind !== "hold" || outcome.reason.kind !== "unknown-signer") return outcome;
  return screening.seen.get(outcome.header.opId)?.known === true ? reject(outcome.header, "conflict") : outcome;
}
