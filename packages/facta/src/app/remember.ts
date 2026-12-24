import { z } from "zod";
import { decideRemember, mergeAttributes, normalizeTags, type RememberDecision } from "../core/dedup.ts";
import { memoryScopeSchema } from "../core/op/schemas.ts";
import type { MemoryId } from "../core/op/ids.ts";
import type { MemoryContent, RememberStructure, ReviseStructure } from "../core/op/types.ts";
import type { Redaction } from "../core/redact.ts";
import { buildOp } from "./build-op.ts";
import { commitOps, requireLive, retryOnConflict } from "./commit.ts";
import { incomingAttributes, makeContent, memoryKindSchema, prepareText } from "./content.ts";
import type { AppDeps, CallContext } from "./deps.ts";
import { tryEmbedOne, tryStoreVector } from "./embed.ts";
import { ConflictError, type AppWarning } from "./errors.ts";
import { DEDUP_NEIGHBOURS, DEFAULT_MEMORY_KIND, MAX_INPUT_TAG_CHARS, MAX_INPUT_TAGS, MAX_RAW_TEXT_UNITS } from "./limits.ts";
import { parseCall, parseInput } from "./validate.ts";

export const MemorySourceSchema = z.enum(["manual", "agent", "extracted"]);

export const RememberInputSchema = z.strictObject({
  text: z.string().min(1).max(MAX_RAW_TEXT_UNITS),
  scope: memoryScopeSchema,
  kind: memoryKindSchema.optional(),
  tags: z.array(z.string().max(MAX_INPUT_TAG_CHARS)).max(MAX_INPUT_TAGS).optional(),
  source: MemorySourceSchema,
});
export type RememberInput = z.infer<typeof RememberInputSchema>;

export interface SimilarMemory {
  readonly id: MemoryId;
  readonly text: string;
}

export interface RememberResult {
  readonly id: MemoryId;
  readonly action: "created" | "revised";
  readonly revisedId: MemoryId | null;
  /** Ids in the related band from the dedup search; informational, not persisted (no op type for them in v1). */
  readonly related: readonly MemoryId[];
  /** Live memories close to a new one, most similar first, for the agent to merge; [] on a revise. */
  readonly similar: readonly SimilarMemory[];
  readonly redactions: readonly Redaction[];
  readonly warnings: readonly AppWarning[];
}

interface Plan {
  readonly call: CallContext;
  readonly input: RememberInput;
  readonly text: string;
  readonly vector: Float32Array | null;
}

interface Written {
  readonly id: MemoryId;
  readonly revisedId: MemoryId | null;
  readonly related: readonly MemoryId[];
  readonly similar: readonly SimilarMemory[];
  readonly tagsDropped: boolean;
}

interface Built {
  readonly structure: RememberStructure | ReviseStructure;
  readonly content: MemoryContent;
  readonly tagsDropped: boolean;
}

async function findDecision(deps: AppDeps, plan: Plan): Promise<RememberDecision> {
  if (plan.vector === null) return { kind: "new", related: [], similar: [] };
  const query = { vector: plan.vector, fingerprint: deps.embedder.fingerprint };
  const hits = await deps.store.memories.nearestInScope(plan.input.scope, query, DEDUP_NEIGHBOURS);
  return decideRemember(hits);
}

function buildNew(deps: AppDeps, plan: Plan): Built {
  const { tags, dropped } = normalizeTags(plan.input.tags ?? []);
  const kind = plan.input.kind ?? DEFAULT_MEMORY_KIND;
  return {
    structure: { type: "remember/v1", createdAt: deps.clock.wallMs(), source: plan.input.source },
    content: makeContent(plan.call, { text: plan.text, scope: plan.input.scope, kind, tags }),
    tagsDropped: dropped > 0,
  };
}

async function buildRevise(deps: AppDeps, plan: Plan, prevId: MemoryId): Promise<Built> {
  const prev = await deps.store.memories.get(prevId);
  // The hit was a live head a moment ago; if its content is gone it changed under us.
  if (prev === null || prev.content === null) throw new ConflictError();
  const merged = mergeAttributes(
    { kind: prev.content.kind, tags: prev.content.tags, source: prev.source },
    incomingAttributes(plan.input),
  );
  return {
    structure: { type: "revise/v1", prev: prevId, createdAt: deps.clock.wallMs(), source: merged.source },
    content: makeContent(plan.call, { text: plan.text, scope: plan.input.scope, kind: merged.kind, tags: merged.tags }),
    tagsDropped: merged.droppedTags > 0,
  };
}

/** The texts of `ids`, without those whose record or content is gone. */
async function readSimilar(deps: AppDeps, ids: readonly MemoryId[]): Promise<readonly SimilarMemory[]> {
  const records = await Promise.all(ids.map((id) => deps.store.memories.get(id)));
  return records.flatMap((record) =>
    record === null || record.content === null ? [] : [{ id: record.id, text: record.content.text }],
  );
}

/** One attempt: search, decide, build, commit. Nothing here awaits inside the transaction. */
async function writeOnce(deps: AppDeps, plan: Plan): Promise<Written> {
  const decision = await findDecision(deps, plan);
  const built = decision.kind === "new" ? buildNew(deps, plan) : await buildRevise(deps, plan, decision.prev.id);
  const op = buildOp(deps, built.structure, built.content);
  const revisedId = built.structure.type === "revise/v1" ? built.structure.prev : null;
  // Read before the write: a failed read must not turn a saved memory into an error.
  const similar = decision.kind === "new" ? await readSimilar(deps, decision.similar) : [];
  await commitOps(deps.store, [op], revisedId === null ? undefined : requireLive(op.opId));
  return { id: op.opId, revisedId, related: decision.related, similar, tagsDropped: built.tagsDropped };
}

async function afterCommit(deps: AppDeps, plan: Plan, written: Written): Promise<readonly AppWarning[]> {
  const warnings: AppWarning[] = [];
  if (plan.vector === null) warnings.push("dedup_skipped");
  if (written.tagsDropped) warnings.push("tags_dropped");
  const stored =
    plan.vector !== null && (await tryStoreVector(deps.store, written.id, deps.embedder.fingerprint, plan.vector));
  if (!stored) warnings.push("vector_deferred");
  return warnings;
}

/**
 * redact -> embed -> nearest in scope -> decide -> Remember or Revise -> commit -> vector.
 * Redaction runs first so the vector comes from the stored text. If the embedder fails the
 * memory is still stored without dedup (the embed queue fills the vector later). The embedding
 * is reused when a ConflictError retries the search and commit.
 */
export async function remember(deps: AppDeps, ctx: CallContext, input: RememberInput): Promise<RememberResult> {
  const call = parseCall(ctx);
  const parsed = parseInput(RememberInputSchema, input);
  const { text, redactions } = prepareText(parsed.text);
  const plan: Plan = { call, input: parsed, text, vector: await tryEmbedOne(deps.embedder, text) };
  const written = await retryOnConflict(() => writeOnce(deps, plan));
  const warnings = await afterCommit(deps, plan, written);
  return {
    id: written.id,
    action: written.revisedId === null ? "created" : "revised",
    revisedId: written.revisedId,
    related: written.related,
    similar: written.similar,
    redactions,
    warnings,
  };
}
