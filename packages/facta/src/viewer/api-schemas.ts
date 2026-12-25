import { z } from "zod";
import { memoryScopeSchema, opIdSchema } from "../core/op/schemas.ts";

/* What the viewer's API accepts. */

export const MAX_BODY_BYTES = 16_384;
export const DEFAULT_PAGE = 50;
export const SEARCH_LIMIT = 50;

export const LaunchBodySchema = z.strictObject({ code: z.string().min(1).max(128) });
export const EmptyBodySchema = z.strictObject({});
export const PinBodySchema = z.strictObject({ pinned: z.boolean() });
export const SearchBodySchema = z.strictObject({
  query: z.string().min(1).max(2000),
  scope: memoryScopeSchema.optional(),
});

export const IdSchema = opIdSchema;

export const ListQuerySchema = z.strictObject({
  scope: memoryScopeSchema.optional(),
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(DEFAULT_PAGE),
});
