import { z } from "zod";
import { uuidV7 } from "../schemas/primitives.ts";

export const MAX_DELETE_OP_IDS = 1000;

/** Content parts only: structure parts are kept forever. */
export const DeleteBodiesRequestSchema = z.strictObject({
  opIds: z
    .array(uuidV7)
    .min(1)
    .max(MAX_DELETE_OP_IDS)
    .refine((ids) => new Set(ids).size === ids.length, { message: "opIds must be unique" }),
});
export type DeleteBodiesRequest = z.infer<typeof DeleteBodiesRequestSchema>;

export const DeleteBodiesResponseSchema = z.strictObject({
  deleted: z.array(uuidV7).max(MAX_DELETE_OP_IDS),
  alreadyGone: z.array(uuidV7).max(MAX_DELETE_OP_IDS),
  unknown: z.array(uuidV7).max(MAX_DELETE_OP_IDS),
});
export type DeleteBodiesResponse = z.infer<typeof DeleteBodiesResponseSchema>;
