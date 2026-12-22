import { z } from "zod";

/*
 * The bodies of the three hook routes, shared by the hook client (src/hook) and the daemon.
 * Prompt text travels only in a body, never in a path or a query.
 */

export const HOOK_ROUTES = {
  sessionStart: "/hooks/session-start",
  prompt: "/hooks/prompt",
  sessionEnd: "/hooks/session-end",
} as const;

/** UTF-16 units. The embedder reads far less; this keeps bodies small. */
export const PROMPT_SEND_MAX_CHARS = 8_000;

const SessionSchema = { sessionId: z.string().min(1).max(128), cwd: z.string().min(1).max(4096) };

export const SessionStartRequestSchema = z.strictObject({ ...SessionSchema, source: z.string().max(32) });
export type SessionStartRequest = z.infer<typeof SessionStartRequestSchema>;

export const PromptRequestSchema = z.strictObject({ ...SessionSchema, prompt: z.string().max(PROMPT_SEND_MAX_CHARS) });
export type PromptRequest = z.infer<typeof PromptRequestSchema>;

export const SessionEndRequestSchema = z.strictObject({
  ...SessionSchema,
  transcriptPath: z.string().min(1).max(4096),
  event: z.enum(["session-end", "stop"]),
  reason: z.string().max(64).optional(),
});
export type SessionEndRequest = z.infer<typeof SessionEndRequestSchema>;

/** The answer of `session-start` and `prompt`. */
export const ContextResponseSchema = z.strictObject({ additionalContext: z.string().nullable() });
export type ContextResponse = z.infer<typeof ContextResponseSchema>;

export const SessionEndResponseSchema = z.strictObject({
  queued: z.boolean(),
  reason: z.enum(["disabled", "not_a_repo", "invalid_transcript"]).optional(),
});
export type SessionEndResponse = z.infer<typeof SessionEndResponseSchema>;
