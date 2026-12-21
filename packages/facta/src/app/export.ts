import { z } from "zod";
import { memoryScopeSchema } from "../core/op/schemas.ts";
import type { MemoryRecord } from "../core/ports/index.ts";
import type { AppDeps, CallContext } from "./deps.ts";
import { EXPORT_PAGE } from "./limits.ts";
import { parseCall, parseInput } from "./validate.ts";

export const ExportInputSchema = z.strictObject({ scopes: z.array(memoryScopeSchema).max(64).optional() });
export type ExportInput = z.infer<typeof ExportInputSchema>;

/** One export line; key order is part of the format (v1). `origin` is omitted when absent. */
function toLine(record: MemoryRecord): string | null {
  const content = record.content;
  if (content === null) return null;
  const line = {
    v: 1,
    id: record.id,
    scope: content.scope,
    kind: content.kind,
    tags: content.tags,
    source: record.source,
    pinned: record.pinned,
    createdAt: record.createdAt,
    ...(content.origin === undefined ? {} : { origin: content.origin }),
    text: content.text,
  };
  return JSON.stringify(line) + "\n";
}

/** One JSON line per live head that holds content, paged through the store. Read-only. */
export async function* exportJsonl(deps: AppDeps, ctx: CallContext, input: ExportInput): AsyncGenerator<string> {
  parseCall(ctx);
  const { scopes } = parseInput(ExportInputSchema, input);
  const filter = { statuses: ["live" as const], ...(scopes === undefined ? {} : { scopes }) };
  let cursor: string | undefined;
  do {
    const page = await deps.store.memories.heads(filter, { limit: EXPORT_PAGE, ...(cursor === undefined ? {} : { cursor }) });
    for (const record of page.items) {
      const line = toLine(record);
      if (line !== null) yield line;
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
}
