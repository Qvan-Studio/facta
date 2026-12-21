import { z } from "zod";

/*
 * The Claude Code transcript record fields the filter reads. The transcript format is not a
 * documented public API, so every object is loose (unknown fields pass) and only the fields named
 * here are typed. A known field with the wrong type fails the schema and the record is dropped.
 */

export const TextBlockSchema = z.looseObject({ type: z.literal("text"), text: z.string() });
export const BlockSchema = z.looseObject({ type: z.string() }); // any other block type

export const MessageSchema = z.looseObject({
  role: z.enum(["user", "assistant"]),
  content: z.union([z.string(), z.array(BlockSchema)]),
});

/** Parsed first, so a schema change in an unrelated record type never breaks the filter. */
export const RecordHeadSchema = z.looseObject({ type: z.string() });

export const TranscriptRecordSchema = z.looseObject({
  type: z.string(),
  isSidechain: z.boolean().optional(),
  isMeta: z.boolean().optional(),
  isCompactSummary: z.boolean().optional(),
  isApiErrorMessage: z.boolean().optional(),
  entrypoint: z.string().optional(),
  toolUseResult: z.unknown().optional(),
  origin: z.looseObject({ kind: z.string() }).optional(),
  uuid: z.string().optional(),
  sessionId: z.string().optional(),
  timestamp: z.string().optional(),
  cwd: z.string().optional(),
  message: MessageSchema.optional(),
});

export type TranscriptRecord = z.infer<typeof TranscriptRecordSchema>;
