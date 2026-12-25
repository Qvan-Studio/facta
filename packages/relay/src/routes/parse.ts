import type { z } from "zod";
import { RelayError } from "../errors.ts";

/** JSON in strict UTF-8 that matches `schema`, or a 400 that repeats nothing from the request. */
export function parseJson<S extends z.ZodType>(schema: S, bytes: Uint8Array): z.infer<S> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new RelayError("invalid-request", "The body is not JSON");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new RelayError("invalid-request", "The body does not match the request schema");
  return parsed.data;
}
