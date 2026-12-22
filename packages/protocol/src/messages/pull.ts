import { z } from "zod";
import { OpHeaderSchema } from "../header.ts";
import { deviceId, hlc } from "../schemas/primitives.ts";

export const MAX_FRONTIER_KEYS = 1000;
export const MAX_PAGE_LIMIT = 5000;
export const DEFAULT_PAGE_LIMIT = 1000;

/** `POST /v1/groups/:g/headers/query`: a signed POST body keeps the frontier out of the URL. */
export const HeadersQuerySchema = z.strictObject({
  since: z
    .record(deviceId, hlc)
    .refine((frontier) => Object.keys(frontier).length <= MAX_FRONTIER_KEYS, { message: "frontier too large" }),
  limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional(), // default DEFAULT_PAGE_LIMIT
});
export type HeadersQuery = z.infer<typeof HeadersQuerySchema>;

/** Headers sorted by order key (hlc, deviceId, opId). */
export const HeadersPageSchema = z.strictObject({
  headers: z.array(OpHeaderSchema).max(MAX_PAGE_LIMIT),
  more: z.boolean(),
});
export type HeadersPage = z.infer<typeof HeadersPageSchema>;
