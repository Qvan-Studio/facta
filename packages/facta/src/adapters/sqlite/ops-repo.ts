import type { MemoryId, OpId } from "../../core/op/ids.ts";
import { isGroupOp, isMemoryOp, type Frontier, type Op } from "../../core/op/types.ts";
import type { OpLogHeader, OpPage, OpReads, StoreTx } from "../../core/ports/index.ts";
import { isComponentOp, opRefs } from "../../core/reduce/index.ts";
import { opToParts } from "../../core/op/schemas.ts";
import type { SqliteDriver } from "./driver.ts";
import { OP_COLUMNS, O_COLUMNS, opToParams, rowToOp, type OpRow } from "./rows.ts";

const SINCE_MAX_LIMIT = 1000;
const ORDER = "ORDER BY o.hlc, o.device_id, o.op_id";

// Order key (hlc, device_id, op_id) in SQLite's default BINARY collation sorts like JS `<` on
// these ASCII strings. Never add NOCASE here and never sort these in JS with localeCompare.
const COMPONENT_SQL = `
  WITH RECURSIVE mem(id) AS (
    SELECT value FROM json_each(?)
    UNION
    SELECT t2.memory_id FROM mem
      JOIN op_targets t1 ON t1.memory_id = mem.id
      JOIN op_targets t2 ON t2.op_id = t1.op_id
  )
  SELECT DISTINCT ${O_COLUMNS}
  FROM ops o JOIN op_targets t ON t.op_id = o.op_id
  WHERE t.memory_id IN (SELECT id FROM mem)
  ${ORDER}`;

const SELECT_OP = `SELECT ${OP_COLUMNS} FROM ops WHERE op_id = ?`;

/** Every op of the component containing any of `memoryIds`, order-key ascending. */
function componentOps(db: SqliteDriver, memoryIds: readonly MemoryId[]): Op[] {
  if (memoryIds.length === 0) return [];
  return db.prepare(COMPONENT_SQL).all<OpRow>(JSON.stringify(memoryIds)).map(rowToOp);
}

/** A sealed op may be on a relay already, and a component op has materialized rows. */
function discardUnpushed(db: SqliteDriver, opIds: readonly OpId[]): void {
  const select = db.prepare(SELECT_OP);
  const pushed = db.prepare("SELECT 1 AS n FROM sync_push_state WHERE op_id = ? AND state NOT IN ('unsealed', 'sealed')");
  const removals = ["ops", "sync_envelope", "sync_push_state"].map((table) =>
    db.prepare(`DELETE FROM ${table} WHERE op_id = ?`),
  );
  for (const opId of opIds) {
    const row = select.get<OpRow>(opId);
    if (row === undefined) continue;
    if (!isGroupOp(rowToOp(row))) throw new Error("only group ops can be discarded");
    if (pushed.get(opId) !== undefined) throw new Error("an op that was pushed cannot be discarded");
    for (const remove of removals) remove.run(opId);
  }
}

/** `markContentDropped` flags the transaction so it can truncate the WAL after COMMIT. */
export function createTxOps(db: SqliteDriver, now: () => number, markContentDropped: () => void): StoreTx["ops"] {
  const insertOp = db.prepare(
    `INSERT INTO ops (op_id, hlc, device_id, signer_key, op_type, is_group, structure, content, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (op_id) DO NOTHING`,
  );
  const insertTarget = db.prepare(
    "INSERT INTO op_targets (memory_id, op_id) VALUES (?, ?) ON CONFLICT (memory_id, op_id) DO NOTHING",
  );
  const dropBody = db.prepare("UPDATE ops SET content = NULL, body_dropped = 1 WHERE op_id = ?");
  const dropSealed = db.prepare("UPDATE sync_envelope SET content = NULL WHERE op_id = ?");

  const restoreBody = db.prepare("UPDATE ops SET content = ? WHERE op_id = ? AND content IS NULL AND body_dropped = 0");

  return {
    append(op) {
      if (insertOp.run(...opToParams(op, now())).changes === 0) return "duplicate";
      for (const ref of opRefs(op)) insertTarget.run(ref, op.opId);
      return "inserted";
    },
    component: (op) => (isComponentOp(op) ? componentOps(db, opRefs(op)) : []),
    forComponent: (id) => componentOps(db, [id]),
    dropBody(opId) {
      if (dropBody.run(opId).changes === 0) return;
      dropSealed.run(opId);
      markContentDropped();
    },
    restoreBody(op) {
      const { content } = opToParts(op);
      return content !== null && restoreBody.run(JSON.stringify(content), op.opId).changes > 0;
    },
    discardUnpushed: (opIds) => discardUnpushed(db, opIds),
  };
}

function headerOf(db: SqliteDriver, opId: OpId): OpLogHeader | null {
  const row = db.prepare(SELECT_OP).get<OpRow>(opId);
  if (row === undefined) return null;
  const op = rowToOp(row);
  return {
    opId: op.opId,
    hlc: op.hlc,
    deviceId: op.deviceId,
    signerKey: op.signerKey ?? null,
    type: op.structure.type,
    refs: opRefs(op),
    // A group op has no content part to drop.
    contentDropped: isMemoryOp(op) && (row.body_dropped === 1 || row.content === null),
    bodyDropped: isMemoryOp(op) && row.body_dropped === 1,
  };
}

function since(db: SqliteDriver, frontier: Frontier, limit: number): OpPage {
  if (!Number.isInteger(limit) || limit < 1 || limit > SINCE_MAX_LIMIT) {
    throw new RangeError(`since limit must be an integer in 1..${SINCE_MAX_LIMIT}, got ${limit}`);
  }
  const rows = db
    .prepare(
      `SELECT ${O_COLUMNS}
       FROM ops o LEFT JOIN json_each(?) f ON f.key = o.device_id
       WHERE f.value IS NULL OR o.hlc > f.value
       ${ORDER} LIMIT ?`,
    )
    .all<OpRow>(JSON.stringify(frontier), limit + 1);
  return { ops: rows.slice(0, limit).map(rowToOp), more: rows.length > limit };
}

function frontierOf(db: SqliteDriver): Frontier {
  const rows = db
    .prepare("SELECT device_id, max(hlc) AS hlc FROM ops GROUP BY device_id")
    .all<{ device_id: string; hlc: string }>();
  return Object.fromEntries(rows.map((r) => [r.device_id, r.hlc]));
}

/** The port's reads are async, the work is synchronous; a throw becomes a rejection. */
export function createOpReads(db: SqliteDriver): OpReads {
  return {
    since: async (frontier, limit) => since(db, frontier, limit),
    frontier: async () => frontierOf(db),
    header: async (opId) => headerOf(db, opId),
    forComponent: async (id) => componentOps(db, [id]),
    groupOps: async () =>
      db
        .prepare(`SELECT ${OP_COLUMNS} FROM ops o WHERE is_group = 1 ${ORDER}`)
        .all<OpRow>()
        .map(rowToOp),
  };
}
