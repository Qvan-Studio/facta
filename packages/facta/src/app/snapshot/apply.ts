import type { OpHeader } from "../../core/op/header.ts";
import type { PendingEntry } from "../../core/ports/index.ts";
import { readValue, writeValues } from "./state.ts";
import { KEYS, type Fetched, type SnapshotDeps, type VerifiedSnapshot } from "./types.ts";

/*
 * A verified snapshot into the replica: trust ops first, so their signers are known, then the rest
 * in order-key order, in batches. Content is fetched for heads only. Ops already stored are left
 * as they are, so applying twice, or after a half-done attempt, is safe: what was fetched before a
 * failure is committed. The pull frontier is not touched: the tail pull starts where it did before,
 * so an op the producer left out still arrives.
 *
 * At most `CONTENT_PER_CYCLE` contents are fetched, so requests remain for the tail pull. The
 * other heads are stored without theirs, which app/sync's backfill fetches on later cycles.
 */

const BATCH = 2000;
const IN_FLIGHT = 8;
export const CONTENT_PER_CYCLE = 300;

type Entry = VerifiedSnapshot["entries"][number];

interface Context {
  readonly heads: ReadonlySet<string>;
  /** Held ops by opId: their content is here already. */
  readonly pending: ReadonlyMap<string, PendingEntry>;
  /** Content fetches this cycle still has, and the heads stored without theirs for want of one. */
  readonly budget: { left: number; readonly deferred: Set<string> };
}

const plain = (header: OpHeader, structure: Uint8Array, content: Uint8Array | null) => ({
  header,
  envelope: { header, structureCiphertext: structure, contentCiphertext: content },
});

/** The content a held op came with, if it is this header's. */
function heldContent(deps: SnapshotDeps, held: PendingEntry | undefined, header: OpHeader): Uint8Array | null {
  const bytes = held?.envelope?.contentCiphertext ?? null;
  if (bytes === null || held?.header.signature !== header.signature) return null;
  return deps.crypto.hash(bytes) === header.contentHash ? bytes : null;
}

/** A TransportError is thrown on, for the batch to stop at. */
async function fetchEntry(deps: SnapshotDeps, context: Context, { header, structure }: Entry): Promise<Fetched> {
  const { heads, pending, budget } = context;
  const held = heldContent(deps, pending.get(header.opId), header);
  if (held !== null || !heads.has(header.opId)) return plain(header, structure, held);
  if (budget.left === 0) {
    budget.deferred.add(header.opId);
    return plain(header, structure, null);
  }
  budget.left -= 1;
  const content = await deps.transport.getBody(header.opId, "content");
  if (content.kind === "missing") return { header, awaiting: "missing" };
  // Gone content is never refetched: the op applies without it.
  if (content.kind === "gone") return { ...plain(header, structure, null), gone: true };
  if (deps.crypto.hash(content.bytes) !== header.contentHash) return { header, awaiting: "hash-mismatch" };
  return plain(header, structure, content.bytes);
}

interface Batch {
  /** A prefix of the entries, in their order. */
  readonly fetched: readonly Fetched[];
  readonly error?: unknown;
}

/** `IN_FLIGHT` at a time; the first failure stops them all. */
async function fetchBatch(deps: SnapshotDeps, context: Context, entries: readonly Entry[]): Promise<Batch> {
  const out: (Fetched | undefined)[] = entries.map(() => undefined);
  let next = 0;
  let failure: { readonly error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < entries.length && failure === undefined; index = next++) {
      try {
        out[index] = await fetchEntry(deps, context, entries[index] as Entry);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: IN_FLIGHT }, worker));
  const end = out.indexOf(undefined);
  const fetched = out.slice(0, end === -1 ? out.length : end) as Fetched[];
  return failure === undefined ? { fetched } : { fetched, error: failure.error };
}

async function unstored(deps: SnapshotDeps, entries: readonly Entry[]): Promise<Entry[]> {
  const found: Entry[] = [];
  for (const entry of entries) {
    if ((await deps.store.ops.header(entry.header.opId)) === null) found.push(entry);
  }
  return found;
}

/** Written before the ops are: a crash between the two must not lose which content is owed. */
async function defer(deps: SnapshotDeps, fetched: readonly Fetched[], deferred: ReadonlySet<string>): Promise<void> {
  const added = fetched.map((item) => item.header.opId).filter((id) => deferred.has(id));
  if (added.length === 0) return;
  const before = (await readValue<string[]>(deps.store, KEYS.deferredContent)) ?? [];
  await writeValues(deps.store, { [KEYS.deferredContent]: [...new Set([...before, ...added])] });
}

export interface Applied {
  /** Ops this attempt stored or queued that were neither before: its progress. */
  readonly stored: number;
  /** What cut it off, after the finished prefix was committed. */
  readonly error?: unknown;
}

export async function applySnapshot(deps: SnapshotDeps, { entries, heads }: VerifiedSnapshot): Promise<Applied> {
  const trust = entries.filter((e) => e.header.trustType !== undefined);
  const rest = entries.filter((e) => e.header.trustType === undefined);
  const ordered = [...trust, ...rest];
  const budget = { left: CONTENT_PER_CYCLE, deferred: new Set<string>() };
  let stored = 0;
  for (let at = 0; at < ordered.length; at += BATCH) {
    const fresh = await unstored(deps, ordered.slice(at, at + BATCH));
    if (fresh.length === 0) continue;
    const pending = new Map((await deps.store.sync.pending()).map((entry) => [entry.opId, entry]));
    const { fetched, error } = await fetchBatch(deps, { heads, pending, budget }, fresh);
    await defer(deps, fetched, budget.deferred);
    if (fetched.length > 0) await deps.intake(fetched);
    stored += fetched.filter((item) => !pending.has(item.header.opId)).length;
    if (error !== undefined) return { stored, error };
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { stored };
}
