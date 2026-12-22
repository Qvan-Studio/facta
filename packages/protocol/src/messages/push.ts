import { z } from "zod";
import { OpHeaderSchema } from "../header.ts";
import { uuidV7 } from "../schemas/primitives.ts";

export const MAX_PUSH_HEADERS = 1000;

export const PushHeadersRequestSchema = z.strictObject({
  headers: z.array(OpHeaderSchema).min(1).max(MAX_PUSH_HEADERS),
});
export type PushHeadersRequest = z.infer<typeof PushHeadersRequestSchema>;

/** opIds; matches the client's PushResult. */
export const PushHeadersResponseSchema = z.strictObject({
  accepted: z.array(uuidV7).max(MAX_PUSH_HEADERS),
  duplicate: z.array(uuidV7).max(MAX_PUSH_HEADERS),
});
export type PushHeadersResponse = z.infer<typeof PushHeadersResponseSchema>;
