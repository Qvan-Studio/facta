import type { SqliteDriver } from "../driver.ts";

export interface NewHeader {
  readonly group: string;
  readonly opId: string;
  readonly deviceId: string;
  readonly hlc: string;
  readonly trustType: string | null;
  /** Its structure body may go over the storage quota. */
  readonly structureReserve: boolean;
  readonly json: string; // canonicalize(header)
  readonly receivedAtMs: number;
}

export function insertHeader(db: SqliteDriver, h: NewHeader): void {
  db.run(
    `INSERT INTO headers (sync_group_id, op_id, device_id, hlc, trust_type, structure_reserve, header_json, received_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    h.group,
    h.opId,
    h.deviceId,
    h.hlc,
    h.trustType,
    h.structureReserve ? 1 : 0,
    h.json,
    h.receivedAtMs,
  );
}

export function getHeaderJson(db: SqliteDriver, group: string, opId: string): string | undefined {
  return db.get<{ json: string }>("SELECT header_json AS json FROM headers WHERE sync_group_id = ? AND op_id = ?", group, opId)
    ?.json;
}

export function hasStructureReserve(db: SqliteDriver, group: string, opId: string): boolean {
  const row = db.get<{ reserve: number }>(
    "SELECT structure_reserve AS reserve FROM headers WHERE sync_group_id = ? AND op_id = ?",
    group,
    opId,
  );
  return row?.reserve === 1;
}

export function newestHlc(db: SqliteDriver, group: string, deviceId: string): string | null {
  const row = db.get<{ hlc: string | null }>(
    "SELECT max(hlc) AS hlc FROM headers WHERE sync_group_id = ? AND device_id = ?",
    group,
    deviceId,
  );
  return row?.hlc ?? null;
}

export function listTrustHeaderJson(db: SqliteDriver, group: string): string[] {
  return db
    .all<{ json: string }>("SELECT header_json AS json FROM headers WHERE sync_group_id = ? AND trust_type IS NOT NULL", group)
    .map((row) => row.json);
}

export function listDeviceIds(db: SqliteDriver, group: string): string[] {
  return db
    .all<{ id: string }>("SELECT DISTINCT device_id AS id FROM headers WHERE sync_group_id = ?", group)
    .map((row) => row.id);
}

/** One device's headers after `hlc` (the empty string means all), oldest first. */
export function listHeaderJsonAfter(db: SqliteDriver, group: string, deviceId: string, hlc: string, limit: number): string[] {
  return db
    .all<{ json: string }>(
      "SELECT header_json AS json FROM headers WHERE sync_group_id = ? AND device_id = ? AND hlc > ? ORDER BY hlc LIMIT ?",
      group,
      deviceId,
      hlc,
      limit,
    )
    .map((row) => row.json);
}
