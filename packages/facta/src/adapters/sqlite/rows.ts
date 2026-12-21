import type { Op } from "../../core/op/types.ts";
import { isGroupOp } from "../../core/op/types.ts";
import { opToParts, parseOpParts } from "../../core/op/schemas.ts";
import type { SqlValue } from "./driver.ts";

/** The `ops` columns that make an Op (not the local-only seq and received_at). */
export interface OpRow {
  readonly op_id: string;
  readonly hlc: string;
  readonly device_id: string;
  readonly signer_key: string | null;
  readonly op_type: string;
  readonly is_group: number;
  readonly structure: string;
  readonly content: string | null;
  readonly body_dropped: number;
}

export const OP_COLUMNS = "op_id, hlc, device_id, signer_key, op_type, is_group, structure, content, body_dropped";
/** The same columns qualified with the alias `o`. */
export const O_COLUMNS = OP_COLUMNS.split(", ")
  .map((column) => `o.${column}`)
  .join(", ");

/** Parameters for `INSERT INTO ops (op_id ... content, received_at)` (body_dropped defaults to 0). */
export function opToParams(op: Op, receivedAt: number): SqlValue[] {
  const parts = opToParts(op);
  return [
    op.opId,
    op.hlc,
    op.deviceId,
    op.signerKey ?? null,
    op.structure.type,
    isGroupOp(op) ? 1 : 0,
    JSON.stringify(parts.structure),
    parts.content === null ? null : JSON.stringify(parts.content),
    receivedAt,
  ];
}

/** Rows are validated on the way out, like any op from outside the core. */
export function rowToOp(row: OpRow): Op {
  const parsed = parseOpParts(
    {
      opId: row.op_id,
      hlc: row.hlc,
      deviceId: row.device_id,
      ...(row.signer_key === null ? {} : { signerKey: row.signer_key }),
    },
    JSON.parse(row.structure) as unknown,
    row.content === null ? null : (JSON.parse(row.content) as unknown),
  );
  if (!parsed.ok) throw new Error(`Stored op ${row.op_id} is invalid (${parsed.error}): ${parsed.detail}`);
  return parsed.op;
}
