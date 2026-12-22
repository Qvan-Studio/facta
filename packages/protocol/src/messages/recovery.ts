import { z } from "zod";
import { syncGroupId } from "../schemas/primitives.ts";

export const MAX_RECOVERY_GROUPS = 100;

/** The request body is `{}`: the recovery key is the request signer. */
export const RecoveryLookupRequestSchema = z.strictObject({});

export const RecoveryLookupResponseSchema = z.strictObject({
  syncGroupIds: z.array(syncGroupId).max(MAX_RECOVERY_GROUPS),
});
export type RecoveryLookupResponse = z.infer<typeof RecoveryLookupResponseSchema>;
