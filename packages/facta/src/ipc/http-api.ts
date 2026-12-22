import { z } from "zod";
import { METHODS } from "./methods.ts";

/*
 * The HTTP API's bodies, client-safe like the rest of `ipc/`. `POST /recall` takes the same
 * fields as the socket's `memory.recall` (the query is in the body, never in the URL), and `cwd`
 * replaces the socket's `ctx`.
 */

export const RecallRequestSchema = z.strictObject({
  query: z.string().min(1).max(2000),
  cwd: z.string().min(1).max(4096).optional(),
  limit: z.number().int().min(1).max(20).optional(),
  scope: z.enum(["repo", "global", "all"]).optional(),
});
export type RecallRequest = z.infer<typeof RecallRequestSchema>;

export const RecallResponseSchema = METHODS["memory.recall"].result;
export type RecallResponse = z.infer<typeof RecallResponseSchema>;

export const HealthResponseSchema = z.strictObject({
  ok: z.literal(true),
  protocolVersion: z.string(),
  daemonVersion: z.string(),
  embedBacklog: z.number().int().nonnegative(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
