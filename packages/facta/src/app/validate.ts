import type { z } from "zod";
import { InvalidInputError } from "./errors.ts";
import { CallContextSchema, type CallContext } from "./deps.ts";

/** Parses with `schema`; the first failing path becomes `field`. The message never echoes the input. */
export function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const field = issue === undefined || issue.path.length === 0 ? "input" : issue.path.map(String).join(".");
  throw new InvalidInputError(field, `Invalid ${field} (${issue?.code ?? "invalid"})`);
}

export function parseCall(ctx: unknown): CallContext {
  return parseInput(CallContextSchema, ctx);
}
