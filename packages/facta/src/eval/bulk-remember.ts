import { applyOpsInTx } from "../app/apply-ops.ts";
import { buildOp } from "../app/build-op.ts";
import type { AppDeps } from "../app/deps.ts";
import { embedPending } from "../app/embed-pending.ts";
import { MAX_EMBED_PENDING } from "../app/limits.ts";
import type { MemoryId } from "../core/op/ids.ts";
import type { MemoryScope, Op } from "../core/op/types.ts";

const BATCH = 500;
const ORIGIN = { agent: "facta-eval" } as const;

export interface EvalMemoryInput {
  readonly text: string;
  readonly scope: MemoryScope;
  readonly createdAt: number; // ms
  readonly pinned?: boolean; // bench corpus only
  readonly vector?: Float32Array; // required with kind 'given', forbidden with 'onnx'
}

/** 'given': the caller supplies the vectors. 'onnx': the model computes them after the load. */
export type VectorSource = "given" | "onnx";

function checkVectors(source: VectorSource, items: readonly EvalMemoryInput[]): void {
  const wanted = source === "given";
  const wrong = items.findIndex((item) => (item.vector !== undefined) !== wanted);
  if (wrong === -1) return;
  const rule = wanted ? "requires a vector" : "forbids a vector";
  throw new Error(`Embedder kind '${source}' ${rule}, but item ${wrong} does not comply`);
}

/** The Remember op, followed by its Pin for a pinned item. Its opId is the version id. */
function opsFor(deps: AppDeps, item: EvalMemoryInput): { readonly id: MemoryId; readonly ops: readonly Op[] } {
  const remember = buildOp(
    deps,
    { type: "remember/v1", createdAt: item.createdAt, source: "agent" },
    { text: item.text, scope: item.scope, kind: "fact", tags: [], origin: ORIGIN },
  );
  if (item.pinned !== true) return { id: remember.opId, ops: [remember] };
  const pin = buildOp(deps, { type: "pin/v1", chain: remember.opId, value: true }, null);
  return { id: remember.opId, ops: [remember, pin] };
}

async function writeMemories(deps: AppDeps, items: readonly EvalMemoryInput[]): Promise<MemoryId[]> {
  const ids: MemoryId[] = [];
  for (let start = 0; start < items.length; start += BATCH) {
    const built = items.slice(start, start + BATCH).map((item) => opsFor(deps, item));
    await deps.store.transact((tx) => void applyOpsInTx(tx, built.flatMap((entry) => entry.ops)));
    ids.push(...built.map((entry) => entry.id));
  }
  return ids;
}

async function storeGiven(deps: AppDeps, ids: readonly MemoryId[], items: readonly EvalMemoryInput[]): Promise<void> {
  for (const [i, id] of ids.entries()) {
    const outcome = await deps.store.vectors.set(id, deps.embedder.fingerprint, items[i]!.vector!);
    if (outcome !== "stored") throw new Error(`The store refused the vector of item ${i}`);
  }
}

async function embedBacklog(deps: AppDeps): Promise<void> {
  for (;;) {
    const { embedded, backlog } = await embedPending(deps, { limit: MAX_EMBED_PENDING });
    if (backlog === 0) return;
    if (embedded === 0) throw new Error(`Embedding made no progress with ${backlog} memories left`);
  }
}

/**
 * Eval-only bulk loader: Remember ops with no dedup and no redaction, 500 per transaction, then
 * the vectors. Returns version ids in input order.
 */
export async function bulkRemember(
  deps: AppDeps,
  source: VectorSource,
  items: readonly EvalMemoryInput[],
): Promise<readonly MemoryId[]> {
  checkVectors(source, items);
  const ids = await writeMemories(deps, items);
  if (source === "given") await storeGiven(deps, ids, items);
  else await embedBacklog(deps);
  return ids;
}
