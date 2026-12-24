import type { OpHeader } from "../../core/op/header.ts";
import { opToParts, parseOpParts } from "../../core/op/schemas.ts";
import type {
  ContentGoneEntry,
  Envelope,
  OutboxEntry,
  PendingEntry,
  PushState,
  RejectedEntry,
  SyncStateReads,
  SyncStateTxReads,
  SyncStateWrites,
} from "../../core/ports/index.ts";
import type { SqliteDriver } from "./driver.ts";
import { O_COLUMNS, rowToOp, type OpRow } from "./rows.ts";
import { createSnapshotReads, createSnapshotWrites } from "./snapshot-repo.ts";

/* The sync sub-port over the `sync_*` tables. Headers are stored as JSON, ciphertexts as BLOBs. */

interface EnvelopeRow {
  readonly header: string | null;
  readonly structure: Uint8Array | null;
  readonly content: Uint8Array | null;
}

const UNFINISHED = `
  FROM ops o
  LEFT JOIN sync_push_state s ON s.op_id = o.op_id
  LEFT JOIN sync_envelope e ON e.op_id = o.op_id
  WHERE o.device_id = ? AND coalesce(s.state, 'unsealed') NOT IN ('complete', 'conflict')`;

const OUTBOX = `
  SELECT ${O_COLUMNS}, coalesce(s.state, 'unsealed') AS state,
    e.header AS env_header, e.structure AS env_structure, e.content AS env_content
  ${UNFINISHED}
  ORDER BY o.hlc, o.device_id, o.op_id LIMIT ?`;

/** Null when there is no envelope row. Buffers are copied into plain Uint8Arrays. */
function toEnvelope({ header, structure, content }: EnvelopeRow): Envelope | null {
  if (header === null || structure === null) return null;
  return {
    header: JSON.parse(header) as OpHeader,
    structureCiphertext: new Uint8Array(structure),
    contentCiphertext: content === null ? null : new Uint8Array(content),
  };
}

type OutboxRow = OpRow & {
  readonly state: PushState;
  readonly env_header: string | null;
  readonly env_structure: Uint8Array | null;
  readonly env_content: Uint8Array | null;
};

const toOutbox = (row: OutboxRow): OutboxEntry => ({
  opId: row.op_id,
  op: rowToOp(row),
  state: row.state,
  envelope: toEnvelope({ header: row.env_header, structure: row.env_structure, content: row.env_content }),
});

interface PendingRow {
  readonly op_id: string;
  readonly device_id: string;
  readonly header: string;
  readonly op: string | null;
  readonly env_header: string | null;
  readonly env_structure: Uint8Array | null;
  readonly env_content: Uint8Array | null;
  readonly reason: string;
  readonly first_seen_at: number;
  readonly next_attempt_at: number;
}

/** A held op came from another device, so it is validated again on the way out. */
function toHeldOp(json: string): PendingEntry["op"] {
  const { opId, hlc, deviceId, signerKey, structure, content } = JSON.parse(json) as Record<string, unknown>;
  const meta = { opId, hlc, deviceId, ...(signerKey === undefined ? {} : { signerKey }) };
  const parsed = parseOpParts(meta as Parameters<typeof parseOpParts>[0], structure, content);
  if (!parsed.ok) throw new Error(`A held op is invalid (${parsed.error})`);
  return parsed.op;
}

const toPending = (row: PendingRow): PendingEntry => ({
  opId: row.op_id,
  deviceId: row.device_id,
  header: JSON.parse(row.header) as OpHeader,
  op: row.op === null ? null : toHeldOp(row.op),
  envelope: toEnvelope({ header: row.env_header, structure: row.env_structure, content: row.env_content }),
  reason: JSON.parse(row.reason) as PendingEntry["reason"],
  firstSeenAt: row.first_seen_at,
  nextAttemptAt: row.next_attempt_at,
});

const READY_DELETES = `
  SELECT d.op_id FROM sync_relay_delete d
  JOIN sync_push_state target ON target.op_id = d.op_id AND target.state IN ('headers-pushed', 'complete')
  JOIN sync_push_state reason ON reason.op_id = d.reason_op_id AND reason.state = 'complete'
  WHERE d.sent_at IS NULL ORDER BY d.queued_at, d.op_id LIMIT ? OFFSET ?`;

function retentionReads(db: SqliteDriver) {
  return {
    relayDeletesReady: async (limit: number, skip = 0) =>
      db.prepare(READY_DELETES).all<{ op_id: string }>(limit, skip).map((row) => row.op_id),
    relayDeletesQueued: async () =>
      db.prepare("SELECT count(*) AS n FROM sync_relay_delete WHERE sent_at IS NULL").get<{ n: number }>()?.n ?? 0,
    contentGone: async () =>
      db
        .prepare("SELECT op_id AS opId, device_id AS deviceId, seen_at AS seenAt FROM sync_content_gone ORDER BY seen_at, op_id")
        .all<ContentGoneEntry>()
        .map((row) => ({ ...row })),
  };
}

function retentionWrites(db: SqliteDriver, now: () => number) {
  return {
    queueRelayDelete: (opId: string, reasonOpId: string) => {
      db.prepare(
        `INSERT INTO sync_relay_delete (op_id, reason_op_id, queued_at) VALUES (?, ?, ?)
         ON CONFLICT (op_id) DO UPDATE SET reason_op_id = excluded.reason_op_id WHERE sent_at IS NULL`,
      ).run(opId, reasonOpId, now());
    },
    markRelayDeleted: (opIds: readonly string[]) => {
      db.prepare("UPDATE sync_relay_delete SET sent_at = ? WHERE op_id IN (SELECT value FROM json_each(?))").run(
        now(),
        JSON.stringify(opIds),
      );
    },
    recordContentGone: (opId: string, deviceId: string, seenAt: number) => {
      db.prepare("INSERT OR IGNORE INTO sync_content_gone (op_id, device_id, seen_at) VALUES (?, ?, ?)").run(
        opId,
        deviceId,
        seenAt,
      );
    },
    clearContentGone: (opIds: readonly string[]) => {
      db.prepare("DELETE FROM sync_content_gone WHERE op_id IN (SELECT value FROM json_each(?))").run(JSON.stringify(opIds));
    },
  };
}

const PENDING = "SELECT * FROM sync_pending ORDER BY hlc, device_id, op_id";
const VALUE = "SELECT value FROM sync_kv WHERE key = ?";

const pendingOf = (db: SqliteDriver) => db.prepare(PENDING).all<PendingRow>().map(toPending);
const valueOf = (db: SqliteDriver, key: string) => db.prepare(VALUE).get<{ value: string }>(key)?.value;

export function createSyncReads(db: SqliteDriver): SyncStateReads {
  return {
    ...createSnapshotReads(db),
    envelope: async (opId) => {
      const row = db.prepare("SELECT header, structure, content FROM sync_envelope WHERE op_id = ?").get<EnvelopeRow>(opId);
      return row === undefined ? undefined : (toEnvelope(row) ?? undefined);
    },
    outbox: async (localDeviceId, limit) => db.prepare(OUTBOX).all<OutboxRow>(localDeviceId, limit).map(toOutbox),
    outboxCount: async (localDeviceId) =>
      db.prepare(`SELECT count(*) AS n ${UNFINISHED}`).get<{ n: number }>(localDeviceId)?.n ?? 0,
    pullFrontier: async () =>
      Object.fromEntries(
        db
          .prepare("SELECT device_id, hlc FROM sync_frontier")
          .all<{ device_id: string; hlc: string }>()
          .map((row) => [row.device_id, row.hlc]),
      ),
    pending: async () => pendingOf(db),
    rejected: async (limit) =>
      db
        .prepare("SELECT op_id AS opId, device_id AS deviceId, why, at FROM sync_rejected ORDER BY at DESC, op_id DESC LIMIT ?")
        .all<RejectedEntry>(limit)
        .map((row) => ({ ...row })),
    rejectedCount: async () => db.prepare("SELECT count(*) AS n FROM sync_rejected").get<{ n: number }>()?.n ?? 0,
    rejectedAmong: async (opIds) =>
      db
        .prepare("SELECT op_id AS opId FROM sync_rejected WHERE op_id IN (SELECT value FROM json_each(?))")
        .all<{ opId: string }>(JSON.stringify(opIds))
        .map((row) => row.opId),
    getValue: async (key) => valueOf(db, key),
    ...retentionReads(db),
  };
}

function putPending(db: SqliteDriver, entry: PendingEntry): void {
  const { opId, deviceId, header, op, envelope } = entry;
  const parts = op === null ? null : { ...op, ...opToParts(op) };
  db.prepare(
    `INSERT OR REPLACE INTO sync_pending (op_id, device_id, hlc, header, op, env_header, env_structure, env_content,
       reason, first_seen_at, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    opId,
    deviceId,
    header.hlc,
    JSON.stringify(header),
    parts === null ? null : JSON.stringify(parts),
    envelope === null ? null : JSON.stringify(envelope.header),
    envelope?.structureCiphertext ?? null,
    envelope?.contentCiphertext ?? null,
    JSON.stringify(entry.reason),
    entry.firstSeenAt,
    entry.nextAttemptAt,
  );
}

function setPullFrontier(db: SqliteDriver, frontier: Readonly<Record<string, string>>): void {
  db.prepare("DELETE FROM sync_frontier").run();
  const insert = db.prepare("INSERT INTO sync_frontier (device_id, hlc) VALUES (?, ?)");
  for (const [deviceId, hlc] of Object.entries(frontier)) insert.run(deviceId, hlc);
}

/** The content is left out when the op's was dropped: nothing sealed may outlive it. */
const SAVE_ENVELOPE = `
  INSERT OR REPLACE INTO sync_envelope (op_id, header, structure, content)
  VALUES (?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM ops WHERE op_id = ? AND body_dropped = 1) THEN NULL ELSE ? END)`;

export function createSyncWrites(db: SqliteDriver, now: () => number): SyncStateWrites & SyncStateTxReads {
  return {
    pending: () => pendingOf(db),
    getValue: (key) => valueOf(db, key),
    ...createSnapshotWrites(db),
    saveEnvelope: (opId, { header, structureCiphertext, contentCiphertext }) => {
      db.prepare(SAVE_ENVELOPE).run(opId, JSON.stringify(header), structureCiphertext, opId, contentCiphertext);
    },
    setPushState: (opIds, state) => {
      const upsert = db.prepare("INSERT OR REPLACE INTO sync_push_state (op_id, state) VALUES (?, ?)");
      for (const opId of opIds) upsert.run(opId, state);
    },
    dropContentCiphertext: (opId) => void db.prepare("UPDATE sync_envelope SET content = NULL WHERE op_id = ?").run(opId),
    setPullFrontier: (frontier) => setPullFrontier(db, frontier),
    putPending: (entry) => putPending(db, entry),
    removePending: (opId) => void db.prepare("DELETE FROM sync_pending WHERE op_id = ?").run(opId),
    recordRejected: ({ opId, deviceId, why, at }) => {
      db.prepare("INSERT OR IGNORE INTO sync_rejected (op_id, device_id, why, at) VALUES (?, ?, ?, ?)").run(
        opId,
        deviceId,
        why,
        at,
      );
    },
    setValue: (key, value) => void db.prepare("INSERT OR REPLACE INTO sync_kv (key, value) VALUES (?, ?)").run(key, value),
    ...retentionWrites(db, now),
  };
}
