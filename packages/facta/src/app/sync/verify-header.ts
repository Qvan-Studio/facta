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
  /** Signatures of the headers already taken from this pull, by opId. */
  readonly seen: Map<string, string>;
}

const reject = (header: OpHeader, why: "bad-signature" | "wrong-group" | "trust-fields" | "conflict"): Outcome => ({
  kind: "reject",
  header,
  why,
});

/** Another header under an opId that is already held or taken: the first one stays. */
function collides(screening: Screening, header: OpHeader, known: boolean): boolean {
  const seen = screening.seen.get(header.opId);
  if (seen !== undefined) return seen !== header.signature;
  const held = screening.pending.get(header.opId);
  if (held === undefined || held.header.signature === header.signature) return false;
  // Anyone can sign under a new key, so a stranger's header never blocks a known signer's.
  return !(held.reason.kind === "unknown-signer" && known);
}

/** An outcome that settles the header, or null when its bodies are to be fetched. */
export async function screen(deps: SyncDeps, screening: Screening, header: OpHeader): Promise<Outcome | null> {
  if (header.syncGroupId !== deps.currentSyncGroupId()) return reject(header, "wrong-group");
  if ((await deps.store.ops.header(header.opId)) !== null) return { kind: "skip", header, verified: false };
  if (!deps.crypto.verifyHeader(header)) return reject(header, "bad-signature");
  const { admission } = screening.run;
  if (!mayWriteAs(header, admission.recoveryKey)) return reject(header, "trust-fields");
  const known = admission.isKnown(signerOf(header));
  if (screening.seen.get(header.opId) === header.signature) return { kind: "skip", header, verified: known };
  if (collides(screening, header, known)) return reject(header, "conflict");
  screening.seen.set(header.opId, header.signature);
  if (known) return null;
  return { kind: "hold", header, reason: { kind: "unknown-signer" }, op: null, envelope: null };
}
