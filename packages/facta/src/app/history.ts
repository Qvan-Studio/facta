import { z } from "zod";
import type { HlcString } from "../core/hlc.ts";
import { opIdSchema } from "../core/op/schemas.ts";
import type { DeviceId, MemoryId, OpId } from "../core/op/ids.ts";
import type { MemoryOrigin, OpType } from "../core/op/types.ts";
import type { VersionStatus } from "../core/reduce/state.ts";
import type { AppDeps, CallContext } from "./deps.ts";
import { NotFoundError } from "./errors.ts";
import { parseCall, parseInput } from "./validate.ts";

export const HistoryInputSchema = z.strictObject({ id: opIdSchema });
export type HistoryInput = z.infer<typeof HistoryInputSchema>;

export interface HistoryVersion {
  readonly id: MemoryId;
  readonly deviceId: DeviceId;
  readonly hlc: HlcString;
  readonly createdAt: number;
  readonly status: VersionStatus;
  readonly trimmedBy: OpId | null;
  readonly forgottenBy: OpId | null;
  readonly text: string | null; // null when the content is gone
  readonly origin: MemoryOrigin | null;
}
export interface HistoryEvent {
  readonly opId: OpId;
  readonly type: OpType;
  readonly deviceId: DeviceId;
  readonly hlc: HlcString;
}
export interface HistoryResult {
  readonly versions: readonly HistoryVersion[];
  readonly events: readonly HistoryEvent[];
}

/** The chain's versions plus every op event of its component (blame, #25). Read-only. */
export async function history(deps: AppDeps, ctx: CallContext, input: HistoryInput): Promise<HistoryResult> {
  parseCall(ctx);
  const { id } = parseInput(HistoryInputSchema, input);
  const records = await deps.store.memories.chain(id);
  if (records.length === 0) throw new NotFoundError(id);
  const ops = await deps.store.ops.forComponent(id);
  return {
    versions: records.map((r) => ({
      id: r.id,
      deviceId: r.deviceId,
      hlc: r.hlc,
      createdAt: r.createdAt,
      status: r.status,
      trimmedBy: r.trimmedBy,
      forgottenBy: r.forgottenBy,
      text: r.content?.text ?? null,
      origin: r.content?.origin ?? null,
    })),
    events: ops.map((op) => ({ opId: op.opId, type: op.structure.type, deviceId: op.deviceId, hlc: op.hlc })),
  };
}
