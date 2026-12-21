import type { MemoryContent, MemoryKind, MemoryOrigin, MemoryScope, MemorySource, Op } from "../../core/op/types.ts";
import { isGroupOp } from "../../core/op/types.ts";
import type { MemoryRecord } from "../../core/ports/index.ts";
import type { VersionState, VersionStatus } from "../../core/reduce/index.ts";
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

// ---- memories ----

/** A `memories` row. `seq` is the rowid shared with memories_fts and the vec_* tables. */
export interface MemoryRow {
  readonly seq: number;
  readonly id: string;
  readonly component_root: string;
  readonly head_id: string | null;
  readonly prev_id: string | null;
  readonly successor_id: string | null;
  readonly hlc: string;
  readonly device_id: string;
  readonly created_at: number;
  readonly source: MemorySource;
  readonly status: VersionStatus;
  readonly pinned: number;
  readonly fork_demoted: number;
  readonly trimmed_by: string | null;
  readonly forgotten_by: string | null;
  readonly scope: MemoryScope | null;
  readonly kind: MemoryKind | null;
  readonly tags: string | null; // JSON array
  readonly text: string | null;
  readonly origin: string | null; // JSON object
}

export const MEMORY_COLUMNS =
  "seq, id, component_root, head_id, prev_id, successor_id, hlc, device_id, created_at, source, status, pinned, " +
  "fork_demoted, trimmed_by, forgotten_by, scope, kind, tags, text, origin";
/** The same columns qualified with the alias `m`. */
export const M_COLUMNS = MEMORY_COLUMNS.split(", ")
  .map((column) => `m.${column}`)
  .join(", ");

function contentOf(row: MemoryRow): MemoryContent | null {
  if (row.text === null || row.scope === null || row.kind === null || row.tags === null) return null;
  return {
    text: row.text,
    scope: row.scope,
    kind: row.kind,
    tags: JSON.parse(row.tags) as string[],
    ...(row.origin === null ? {} : { origin: JSON.parse(row.origin) as MemoryOrigin }),
  };
}

export function rowToRecord(row: MemoryRow): MemoryRecord {
  return {
    id: row.id,
    componentId: row.component_root,
    hlc: row.hlc,
    deviceId: row.device_id,
    createdAt: row.created_at,
    source: row.source,
    prev: row.prev_id,
    status: row.status,
    headId: row.head_id,
    successorId: row.successor_id,
    forkDemoted: row.fork_demoted === 1,
    content: contentOf(row),
    trimmedBy: row.trimmed_by,
    forgottenBy: row.forgotten_by,
    pinned: row.pinned === 1,
  };
}

/** The columns of a `memories` row that `replaceComponent` writes, by column name. The content
 *  columns are separate because a version's content never changes once written. */
export type MemoryColumns = Readonly<Record<Exclude<keyof MemoryRow, "seq" | "id">, SqlValue>>;

export function versionToColumns(version: VersionState, componentId: string, pinned: boolean): MemoryColumns {
  const content = version.content;
  return {
    component_root: componentId,
    head_id: version.headId,
    prev_id: version.prev,
    successor_id: version.successorId,
    hlc: version.hlc,
    device_id: version.deviceId,
    created_at: version.createdAt,
    source: version.source,
    status: version.status,
    pinned: pinned ? 1 : 0,
    fork_demoted: version.forkDemoted ? 1 : 0,
    trimmed_by: version.trimmedBy,
    forgotten_by: version.forgottenBy,
    scope: content?.scope ?? null,
    kind: content?.kind ?? null,
    tags: content === null ? null : JSON.stringify(content.tags),
    text: content?.text ?? null,
    origin: content?.origin === undefined ? null : JSON.stringify(content.origin),
  };
}

// ---- vec0 ----

/** vec0 rejects a JS number for rowid, k and metadata integers: bind them as bigint. */
export const big = (n: number | bigint): bigint => BigInt(n);

/** The bytes of the view, not of its whole buffer (a Float32Array may be a slice of a larger one). */
export function vectorBytes(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}
