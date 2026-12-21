import { z } from "zod";
import { mergeAttributes } from "../core/dedup.ts";
import { opIdSchema } from "../core/op/schemas.ts";
import type { MemoryId } from "../core/op/ids.ts";
import type { Redaction } from "../core/redact.ts";
import type { MemoryRecord } from "../core/ports/index.ts";
import { buildOp } from "./build-op.ts";
import { commitOps, requireLive, retryOnConflict } from "./commit.ts";
import { incomingAttributes, makeContent, memoryKindSchema, prepareText } from "./content.ts";
import type { AppDeps, CallContext } from "./deps.ts";
import { tryEmbedOne, tryStoreVector } from "./embed.ts";
import { NotFoundError, type AppWarning } from "./errors.ts";
import { MAX_INPUT_TAG_CHARS, MAX_INPUT_TAGS, MAX_RAW_TEXT_UNITS } from "./limits.ts";
import { MemorySourceSchema } from "./remember.ts";
import { parseCall, parseInput } from "./validate.ts";

export const UpdateInputSchema = z.strictObject({
  id: opIdSchema,
  text: z.string().min(1).max(MAX_RAW_TEXT_UNITS),
  kind: memoryKindSchema.optional(),
  tags: z.array(z.string().max(MAX_INPUT_TAG_CHARS)).max(MAX_INPUT_TAGS).optional(),
  source: MemorySourceSchema,
});
export type UpdateInput = z.infer<typeof UpdateInputSchema>;

export interface UpdateResult {
  readonly id: MemoryId; // the new head
  readonly revisedId: MemoryId; // the head it replaced
  readonly redactions: readonly Redaction[];
  readonly warnings: readonly AppWarning[];
}

/** The chain's current head with its content, from any version id of the chain. */
async function loadHead(deps: AppDeps, id: MemoryId): Promise<MemoryRecord> {
  const target = await deps.store.memories.get(id);
  if (target === null || target.headId === null) throw new NotFoundError(id);
  const head = target.id === target.headId ? target : await deps.store.memories.get(target.headId);
  // A Revise needs the head's scope, which lives in the content part: without it we cannot write.
  if (head === null || head.content === null) throw new NotFoundError(id, `Memory ${id} has no content on this device yet`);
  return head;
}

async function reviseOnce(
  deps: AppDeps,
  call: CallContext,
  input: UpdateInput,
  text: string,
): Promise<{ readonly id: MemoryId; readonly revisedId: MemoryId }> {
  const head = await loadHead(deps, input.id);
  const prev = head.content;
  if (prev === null) throw new NotFoundError(input.id);
  const merged = mergeAttributes(
    { kind: prev.kind, tags: prev.tags, source: head.source },
    incomingAttributes(input),
  );
  const structure = { type: "revise/v1", prev: head.id, createdAt: deps.clock.wallMs(), source: merged.source } as const;
  const content = makeContent(call, { text, scope: prev.scope, kind: merged.kind, tags: merged.tags });
  const op = buildOp(deps, structure, content);
  await commitOps(deps.store, [op], requireLive(op.opId));
  return { id: op.opId, revisedId: head.id };
}

/**
 * Revise the chain's current head. Never deduplicates: the caller named the memory to change.
 * Where the head's content is not held (the Revise needs its scope) the update cannot proceed
 * and raises NotFoundError. The attribute merge keeps the head's source, so a `manual` head
 * stays `manual`.
 */
export async function update(deps: AppDeps, ctx: CallContext, input: UpdateInput): Promise<UpdateResult> {
  const call = parseCall(ctx);
  const parsed = parseInput(UpdateInputSchema, input);
  const { text, redactions } = prepareText(parsed.text);
  const vector = await tryEmbedOne(deps.embedder, text);
  const written = await retryOnConflict(() => reviseOnce(deps, call, parsed, text));
  const stored = vector !== null && (await tryStoreVector(deps.store, written.id, deps.embedder.fingerprint, vector));
  return { ...written, redactions, warnings: stored ? [] : ["vector_deferred"] };
}
