import { z } from "zod";
import { opIdSchema } from "../core/op/schemas.ts";
import { buildOp } from "./build-op.ts";
import { commitOps } from "./commit.ts";
import type { AppDeps, CallContext } from "./deps.ts";
import { NotFoundError } from "./errors.ts";
import { parseCall, parseInput } from "./validate.ts";

export const PinInputSchema = z.strictObject({ id: opIdSchema, value: z.boolean() });
export type PinInput = z.infer<typeof PinInputSchema>;
export interface PinResult {
  readonly changed: boolean;
}

/** Appends a Pin on the chain's head only when the value changes. */
export async function pin(deps: AppDeps, ctx: CallContext, input: PinInput): Promise<PinResult> {
  parseCall(ctx);
  const { id, value } = parseInput(PinInputSchema, input);
  const record = await deps.store.memories.get(id);
  if (record === null || record.headId === null) throw new NotFoundError(id);
  if (record.pinned === value) return { changed: false };
  await commitOps(deps.store, [buildOp(deps, { type: "pin/v1", chain: record.headId, value }, null)]);
  return { changed: true };
}
