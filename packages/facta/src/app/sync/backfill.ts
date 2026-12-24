import { isMemoryOp } from "../../core/op/types.ts";
import { TransportError } from "../../core/ports/index.ts";
import { restoreBodyInTx } from "../apply-ops.ts";
import { readValue, writeValues } from "../snapshot/state.ts";
import { KEYS } from "../snapshot/types.ts";
import { openEnvelope } from "./fetch-and-open.ts";
import type { SyncDeps } from "./types.ts";

/*
 * A snapshot brings content for heads only. When the tail makes another version a live head (a
 * Forget that drops a Supersede link), its content is fetched here, checked against the signed
 * header like any other. So is what a bootstrap left unfetched for later, expired heads included.
 * A few per cycle. What the relay no longer has is remembered and left alone: nothing local is
 * ever deleted.
 */

const PER_CYCLE = 100;
const NOT_ON_RELAY = "backfill.notOnRelay";
const CURSOR = "backfill.cursor";

/** "given-up": asking again would get the same answer. "later": it may not. */
type Result = "restored" | "given-up" | "later";

/** As after a pull: gone content is recorded until a Forget or Trim here explains it. */
async function recordGone(deps: SyncDeps, opId: string, deviceId: string): Promise<void> {
  const version = await deps.store.memories.get(opId);
  if (version !== null && (version.forgottenBy !== null || version.trimmedBy !== null)) return;
  const seenAt = deps.clock.wallMs();
  await deps.store.transact((tx) => tx.sync.recordContentGone(opId, deviceId, seenAt));
}

/** `owed`: a bootstrap left it, so its op may still be held and have no envelope yet. */
async function fill(deps: SyncDeps, opId: string, owed: boolean): Promise<Result> {
  // Forgotten, trimmed or expired away here since it was owed: it is not asked for.
  if ((await deps.store.ops.header(opId))?.bodyDropped === true) return "given-up";
  const envelope = await deps.store.sync.envelope(opId);
  if (envelope === undefined) return owed ? "later" : "given-up";
  const content = await deps.transport.getBody(opId, "content");
  if (content.kind === "gone") {
    await recordGone(deps, opId, envelope.header.deviceId);
    return "given-up";
  }
  if (content.kind !== "ok") return "later";
  if (deps.crypto.hash(content.bytes) !== envelope.header.contentHash) return "later";
  const opened = openEnvelope(deps, { ...envelope, contentCiphertext: content.bytes });
  if (opened.kind !== "opened" || !isMemoryOp(opened.op)) return "given-up";
  const { op } = opened;
  return (await deps.store.transact((tx) => restoreBodyInTx(tx, op))) ? "restored" : "given-up";
}

/** The next ones after where the last cycle stopped, so a stubborn few do not starve the rest. */
function nextBatch(ids: readonly string[], cursor: string): readonly string[] {
  const from = ids.findIndex((id) => id > cursor);
  const rotated = from === -1 ? ids : [...ids.slice(from), ...ids.slice(0, from)];
  return rotated.slice(0, PER_CYCLE);
}

/** After the tail pull. A relay that fails ends the round and never the cycle. */
export async function backfill(deps: SyncDeps): Promise<void> {
  if (deps.crypto.group() === null || deps.crypto.pendingBootstrap() !== null) return;
  const givenUp = new Set((await readValue<string[]>(deps.store, NOT_ON_RELAY)) ?? []);
  const owed = new Set((await readValue<string[]>(deps.store, KEYS.deferredContent)) ?? []);
  const unfetched = await deps.store.memories.unfetchedHeads();
  // What a pull or the bootstrap already found gone is not asked for again.
  const gone = new Set((await deps.store.sync.contentGone()).map((entry) => entry.opId));
  const wanted = [...new Set([...unfetched, ...owed])].sort().filter((id) => !givenUp.has(id) && !gone.has(id));
  if (wanted.length === 0) return;
  let restored = 0;
  let last = (await readValue<string>(deps.store, CURSOR)) ?? "";
  try {
    for (const opId of nextBatch(wanted, last)) {
      const result = await fill(deps, opId, owed.has(opId));
      if (result !== "later") owed.delete(opId);
      if (result === "restored") restored += 1;
      else if (result === "given-up") givenUp.add(opId);
      last = opId;
    }
  } catch (error) {
    if (!(error instanceof TransportError)) throw error;
  }
  await writeValues(deps.store, { [NOT_ON_RELAY]: [...givenUp], [CURSOR]: last, [KEYS.deferredContent]: [...owed] });
  if (restored > 0) deps.afterCommit();
}
