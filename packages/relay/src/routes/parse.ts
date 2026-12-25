import type { z } from "zod";
import { RelayError } from "../errors.ts";

/** The value `bytes` hold as JSON in strict UTF-8, or a 400 that repeats nothing from them. */
export function decodeJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new RelayError("invalid-request", "The body is not JSON");
  }
}

/** `value` as `schema` has it, or a 400 that repeats nothing from the request. */
export function matching<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new RelayError("invalid-request", "The body does not match the request schema");
  return parsed.data;
}

/** JSON in strict UTF-8 that matches `schema`. */
export function parseJson<S extends z.ZodType>(schema: S, bytes: Uint8Array): z.infer<S> {
  return matching(schema, decodeJson(bytes));
}
