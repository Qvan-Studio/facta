import type { MemoryScope } from "../core/op/types.ts";

/** explicit ?? (current is a repo scope ? [current, 'global'] : ['global']). Shared by recall and context. */
export function searchScopes(currentScope: MemoryScope | null, explicit?: readonly MemoryScope[]): MemoryScope[] {
  if (explicit !== undefined) return [...explicit];
  return currentScope !== null && currentScope !== "global" ? [currentScope, "global"] : ["global"];
}
