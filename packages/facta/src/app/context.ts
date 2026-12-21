import { z } from "zod";
import type { MemoryId } from "../core/op/ids.ts";
import { memoryScopeSchema } from "../core/op/schemas.ts";
import { formatContext, type ContextItem } from "../core/context-format.ts";
import type { AppDeps, CallContext } from "./deps.ts";
import type { AppWarning } from "./errors.ts";
import { CONTEXT_CANDIDATE_LIMIT } from "./limits.ts";
import { searchScopes } from "./scopes.ts";
import { surfaceMemories } from "./touch.ts";
import { parseCall, parseInput } from "./validate.ts";

export const ContextInputSchema = z.strictObject({ currentScope: memoryScopeSchema.nullable() });
export type ContextInput = z.infer<typeof ContextInputSchema>;

export interface ContextResult {
  readonly text: string; // "" when there is nothing to show
  readonly includedIds: readonly MemoryId[];
  readonly warnings: readonly AppWarning[];
}

/**
 * Session-start memories: the store's candidates (already ordered by pinned, use count and last
 * active) formatted by #11, then marked surfaced. Surfacing is not use: this never calls
 * `recordUsage`, so recency and `useCount` stay put (docs/design.md, "Recall"). A surfaced Touch
 * goes out at most once per chain per device per 30 days; `surfaceMemories` holds that rule and
 * writes the Touches before the usage rows.
 */
export async function context(deps: AppDeps, ctx: CallContext, input: ContextInput): Promise<ContextResult> {
  parseCall(ctx);
  const { currentScope } = parseInput(ContextInputSchema, input);
  const now = deps.clock.wallMs();
  const records = await deps.store.memories.contextCandidates(searchScopes(currentScope), CONTEXT_CANDIDATE_LIMIT);
  const items = records.flatMap((record): ContextItem[] =>
    record.content === null
      ? []
      : [{ id: record.id, scope: record.content.scope, text: record.content.text, pinned: record.pinned }],
  );
  const { text, includedIds } = formatContext(items, { currentScope });
  const warnings = await surfaceMemories(deps, includedIds, now);
  return { text, includedIds, warnings };
}
