import { z } from "zod";
import { uuidV7 } from "../schemas/primitives.ts";

export const ERROR_CODES = [
  "invalid-request",
  "unauthenticated",
  "forbidden",
  "not-found",
  "not-uploaded",
  "gone",
  "conflict",
  "out-of-order",
  "hash-mismatch",
  "payload-too-large",
  "rate-limited",
  "quota-exceeded",
  "slot-taken",
  "expired",
  "unsupported-version",
  "internal",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const ErrorResponseSchema = z.strictObject({
  error: z.strictObject({
    code: z.enum(ERROR_CODES),
    message: z.string().max(1000),
    opId: uuidV7.optional(),
  }),
});
export type ErrorResponse = z.infer<typeof ErrorResponseSchema>;
