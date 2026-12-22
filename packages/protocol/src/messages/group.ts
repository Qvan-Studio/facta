import { z } from "zod";
import { OpHeaderSchema } from "../header.ts";
import { publicKey, signature, syncGroupId, timestampMs } from "../schemas/primitives.ts";

/** Signed by the recovery key over the JCS of the object without `signature`. */
export const GroupGenesisSchema = z.strictObject({
  type: z.literal("facta-group-genesis"),
  syncGroupId,
  recoverySignKey: publicKey,
  createdAtMs: timestampMs,
  signature,
});
export type GroupGenesis = z.infer<typeof GroupGenesisSchema>;

export const MAX_CREATE_GROUP_HEADERS = 10;

/** `headers` hold the first DeviceAdd (recovery-signed, subjectKey = the request signer) and the first KeyEpoch. */
export const CreateGroupRequestSchema = z.strictObject({
  genesis: GroupGenesisSchema,
  headers: z.array(OpHeaderSchema).min(1).max(MAX_CREATE_GROUP_HEADERS),
});
export type CreateGroupRequest = z.infer<typeof CreateGroupRequestSchema>;

export const CreateGroupResponseSchema = z.strictObject({ syncGroupId });
export type CreateGroupResponse = z.infer<typeof CreateGroupResponseSchema>;
