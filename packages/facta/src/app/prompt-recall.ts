import { z } from "zod";
import { formatContext, type ContextItem } from "../core/context-format.ts";
import type { MemoryId } from "../core/op/ids.ts";
import { memoryScopeSchema } from "../core/op/schemas.ts";
import type { MemoryScope } from "../core/op/types.ts";
import { PROMPT_MAX_RESULTS, selectPromptRecall } from "../core/ranking/thresholds.ts";
import type { AppDeps } from "./deps.ts";
import { tryEmbedOne } from "./embed.ts";
import { MAX_PROMPT_UNITS, PROMPT_CONTEXT_MAX_CHARS } from "./limits.ts";
import { searchScopes } from "./scopes.ts";
import { parseInput } from "./validate.ts";

export const PROMPT_CONTEXT_TITLE = "Facta memories that may be relevant to this prompt";

export const PromptRecallInputSchema = z.strictObject({
  prompt: z.string().max(MAX_PROMPT_UNITS),
  currentScope: memoryScopeSchema.nullable(),
  exclude: z.array(z.string()).default([]), // ids already injected in this session
});
export type PromptRecallInput = z.input<typeof PromptRecallInputSchema>;

export interface PromptRecallResult {
  readonly ids: readonly MemoryId[]; // exactly the ids the text shows
  readonly text: string | null;
}

const NOTHING: PromptRecallResult = { ids: [], text: null };

async function loadItems(deps: AppDeps, ids: readonly MemoryId[]): Promise<ContextItem[]> {
  const records = await Promise.all(ids.map((id) => deps.store.memories.get(id)));
  return records.flatMap((record): ContextItem[] =>
    record === null || record.content === null
      ? []
      : [{ id: record.id, scope: record.content.scope, text: record.content.text, pinned: record.pinned }],
  );
}

async function selectIds(deps: AppDeps, vector: Float32Array, currentScope: MemoryScope | null): Promise<MemoryId[]> {
  const query = { vector, fingerprint: deps.embedder.fingerprint };
  // One more than can be selected: the margin needs the next-best candidate.
  const hits = await deps.store.memories.nearest(query, searchScopes(currentScope), PROMPT_MAX_RESULTS + 1);
  return selectPromptRecall(hits).map((hit) => hit.id as MemoryId);
}

/**
 * Per-prompt recall: vector similarity only (never a keyword fallback) under the margin rule.
 * It only reads; showing the result is recorded by the caller through `surfaceMemories`.
 */
export async function promptRecall(deps: AppDeps, input: PromptRecallInput): Promise<PromptRecallResult> {
  const { prompt, currentScope, exclude } = parseInput(PromptRecallInputSchema, input);
  const vector = await tryEmbedOne(deps.embedder, prompt);
  if (vector === null) return NOTHING;
  const selected = await selectIds(deps, vector, currentScope);
  // Excluded after selection: excluding first would change which candidate is next-best.
  const excluded = new Set(exclude);
  const items = await loadItems(deps, selected.filter((id) => !excluded.has(id)));
  const { text, includedIds } = formatContext(items, {
    currentScope,
    budgetChars: PROMPT_CONTEXT_MAX_CHARS,
    title: PROMPT_CONTEXT_TITLE,
  });
  return includedIds.length === 0 ? NOTHING : { ids: includedIds as readonly MemoryId[], text };
}
