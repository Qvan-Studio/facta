import type { IgnoredAfterResync, SnapshotStateReads, SnapshotStateWrites } from "../../core/ports/index.ts";
import type { SqliteDriver } from "./driver.ts";
import { O_COLUMNS, rowToOp, type OpRow } from "./rows.ts";

/* The snapshot and resync part of the sync sub-port. */

const APPLIED = `
  SELECT ${O_COLUMNS}, e.header AS env_header, e.structure AS env_structure
  FROM ops o
  JOIN sync_push_state s ON s.op_id = o.op_id AND s.state = 'complete'
  JOIN sync_envelope e ON e.op_id = o.op_id`;
const ORDER = "ORDER BY o.hlc, o.device_id, o.op_id LIMIT ?";

const STATS = `
  SELECT (SELECT count(*) FROM sync_push_state s JOIN sync_envelope e ON e.op_id = s.op_id
          JOIN ops o ON o.op_id = s.op_id WHERE s.state = 'complete') AS count,
    (SELECT min(hlc) FROM ops) AS firstHlc`;

const FOREIGN = `
  SELECT 1 AS found FROM ops
  WHERE device_id <> ? AND op_type NOT IN ('device-add/v1','device-remove/v1','key-epoch/v1','recovery-rotate/v1')
  LIMIT 1`;

const IGNORED = `
  SELECT op_id AS opId, op_type AS opType, excerpt, forget_op_id AS forgetOpId, forgotten_by AS forgottenBy,
    forgotten_at AS forgottenAt, recorded_at AS recordedAt
  FROM sync_ignored ORDER BY recorded_at DESC, op_id DESC LIMIT ?`;

type AppliedRow = OpRow & { readonly env_header: string; readonly env_structure: Uint8Array };

const toApplied = (row: AppliedRow) => ({
  op: rowToOp(row),
  envelope: {
    header: JSON.parse(row.env_header) as never,
    structureCiphertext: new Uint8Array(row.env_structure),
    contentCiphertext: null,
  },
});

export function createSnapshotReads(db: SqliteDriver): SnapshotStateReads {
  return {
    snapshotEnvelopes: async (after, limit) => {
      const rows =
        after === null
          ? db.prepare(`${APPLIED} ${ORDER}`).all<AppliedRow>(limit)
          : db
              .prepare(`${APPLIED} WHERE (o.hlc, o.device_id, o.op_id) > (?, ?, ?) ${ORDER}`)
              .all<AppliedRow>(after.hlc, after.deviceId, after.opId, limit);
      return rows.map(toApplied);
    },
    snapshotStats: async () => {
      const row = db.prepare(STATS).get<{ count: number; firstHlc: string | null }>();
      return { count: row?.count ?? 0, firstHlc: row?.firstHlc ?? null };
    },
    hasForeignOps: async (localDeviceId) => db.prepare(FOREIGN).get<{ found: number }>(localDeviceId) !== undefined,
    ignoredAfterResync: async (limit) =>
      db
        .prepare(IGNORED)
        .all<IgnoredAfterResync>(limit)
        .map((row) => ({ ...row })),
    ignoredAfterResyncCount: async () => db.prepare("SELECT count(*) AS n FROM sync_ignored").get<{ n: number }>()?.n ?? 0,
  };
}

export function createSnapshotWrites(db: SqliteDriver): SnapshotStateWrites {
  return {
    recordIgnoredAfterResync: (e) => {
      db.prepare(
        `INSERT OR IGNORE INTO sync_ignored (op_id, op_type, excerpt, forget_op_id, forgotten_by, forgotten_at, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(e.opId, e.opType, e.excerpt, e.forgetOpId, e.forgottenBy, e.forgottenAt, e.recordedAt);
    },
  };
}
