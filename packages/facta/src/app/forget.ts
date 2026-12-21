import { z } from "zod";
import { opIdSchema } from "../core/op/schemas.ts";
import type { MemoryId } from "../core/op/ids.ts";
import { buildOp } from "./build-op.ts";
import { commitOps } from "./commit.ts";
import type { AppDeps, CallContext } from "./deps.ts";
import { InvalidInputError, NotFoundError } from "./errors.ts";
import { HISTORY_MAX_VERSIONS } from "./limits.ts";
import { parseCall, parseInput } from "./validate.ts";

export const ForgetInputSchema = z.strictObject({ id: opIdSchema });
export type ForgetInput = z.infer<typeof ForgetInputSchema>;

export interface ForgetResult {
  readonly status: "forgotten" | "already_forgotten";
  readonly versions: readonly MemoryId[]; // the versions the Forget lists; [] when already forgotten
}

/**
 * One Forget{target: head, versions} naming every non-forgotten version of the chain this
 * replica holds. Their content is dropped inside the same transaction by applyOpsInTx.
 */
export async function forget(deps: AppDeps, ctx: CallContext, input: ForgetInput): Promise<ForgetResult> {
  parseCall(ctx);
  const { id } = parseInput(ForgetInputSchema, input);
  const record = await deps.store.memories.get(id);
  if (record === null) throw new NotFoundError(id);
  if (record.status === "forgotten" || record.headId === null) return { status: "already_forgotten", versions: [] };
  const chain = await deps.store.memories.chain(id);
  const versions = chain.filter((version) => version.headId === record.headId).map((version) => version.id);
  if (versions.length === 0 || versions.length > HISTORY_MAX_VERSIONS) {
    throw new InvalidInputError("id", `The chain has ${versions.length} versions; a Forget lists 1 to ${HISTORY_MAX_VERSIONS}`);
  }
  const op = buildOp(deps, { type: "forget/v1", target: record.headId, versions }, null);
  await commitOps(deps.store, [op]);
  return { status: "forgotten", versions };
}
