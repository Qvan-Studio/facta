import { z } from "zod";
import type { MemoryId } from "../core/op/ids.ts";
import { memoryScopeSchema } from "../core/op/schemas.ts";
import type { MemoryKind, MemoryScope } from "../core/op/types.ts";
import type { RankedCandidate } from "../core/ranking/index.ts";
import type { AppDeps, CallContext } from "./deps.ts";
import type { AppWarning } from "./errors.ts";
import {
  MAX_MEMORY_TEXT_UNITS,
  RECALL_DEFAULT_LIMIT,
  RECALL_MAX_LIMIT,
  RECALL_MAX_SCOPES,
} from "./limits.ts";
import { searchScopes } from "./scopes.ts";
import { searchRanked } from "./search-ranked.ts";
import { emitUsedTouches } from "./touch.ts";
import { parseCall, parseInput } from "./validate.ts";

export const RecallInputSchema = z.strictObject({
  query: z.string().min(1).max(MAX_MEMORY_TEXT_UNITS),
  currentScope: memoryScopeSchema.nullable(),
  scopes: z.array(memoryScopeSchema).min(1).max(RECALL_MAX_SCOPES).optional(),
  limit: z.number().int().min(1).max(RECALL_MAX_LIMIT).optional(),
  recordUse: z.boolean().optional(), // false for browsing (the viewer): no Touch and no usage
});
export type RecallInput = z.infer<typeof RecallInputSchema>;

export interface RecalledMemory {
  readonly id: MemoryId;
  readonly scope: MemoryScope;
  readonly kind: MemoryKind;
  readonly tags: readonly string[];
  readonly text: string;
  readonly pinned: boolean;
  readonly score: number;
}
export interface RecallResult {
  readonly memories: readonly RecalledMemory[];
  readonly warnings: readonly AppWarning[];
}

/** Reads each ranked head; one that was forgotten or lost its content since the search is dropped. */
async function loadMemories(deps: AppDeps, ranked: readonly RankedCandidate[]): Promise<RecalledMemory[]> {
  const records = await Promise.all(ranked.map((candidate) => deps.store.memories.get(candidate.id)));
  return ranked.flatMap((candidate, index): RecalledMemory[] => {
    const record = records[index];
    const content = record?.content;
    if (record === undefined || record === null || content === null || content === undefined) return [];
    const { scope, kind, tags, text } = content;
    return [{ id: candidate.id, scope, kind, tags, text, pinned: record.pinned, score: candidate.score }];
  });
}

/**
 * searchRanked (embed query -> hybrid search -> usage join -> rank) -> load -> Touch -> usage.
 * A failing embedder gives keyword results and `keyword_only`. Nothing here holds a transaction:
 * the embedder and the search run before the one Touch transaction.
 *
 * Decisions: the `used` Touch goes out for ids whose local `useCount` was 0 (another device
 * sending its own first Touch is harmless; the keeper rule only asks whether one exists). It
 * commits BEFORE `recordUsage`, so a crash between them re-emits a duplicate Touch instead of
 * losing it. If the Touch failed, usage is not recorded for those ids either, so the next recall
 * tries the Touch again rather than treating the chain as already signalled.
 */
export async function recall(deps: AppDeps, ctx: CallContext, input: RecallInput): Promise<RecallResult> {
  parseCall(ctx);
  const parsed = parseInput(RecallInputSchema, input);
  const now = deps.clock.wallMs();
  const warnings: AppWarning[] = [];
  const limit = parsed.limit ?? RECALL_DEFAULT_LIMIT;
  const scopes = searchScopes(parsed.currentScope, parsed.scopes);
  const search = { text: parsed.query, scopes, currentScope: parsed.currentScope, limit, now };
  const { ranked, keywordOnly, usageUnreadable } = await searchRanked(deps, search);
  if (keywordOnly) warnings.push("keyword_only");
  if (usageUnreadable) warnings.push("usage_not_recorded");
  const memories = await loadMemories(deps, ranked);
  if (parsed.recordUse === false) return { memories, warnings };
  const useCounts = new Map(ranked.map((candidate) => [candidate.id, candidate.useCount] as const));
  const firstUse = memories.filter((memory) => useCounts.get(memory.id) === 0).map((memory) => memory.id);
  const touchWarnings = await emitUsedTouches(deps, firstUse);
  warnings.push(...touchWarnings);
  const unsignalled = touchWarnings.length > 0 ? new Set(firstUse) : new Set<MemoryId>();
  const toRecord = memories.map((memory) => memory.id).filter((id) => !unsignalled.has(id));
  if (toRecord.length > 0 && !(await tryRecordUsage(deps, toRecord, now))) warnings.push("usage_not_recorded");
  return { memories, warnings: [...new Set(warnings)] };
}

async function tryRecordUsage(deps: AppDeps, ids: readonly MemoryId[], now: number): Promise<boolean> {
  try {
    await deps.store.usage.recordUsage(ids, now);
    return true;
  } catch {
    return false;
  }
}
