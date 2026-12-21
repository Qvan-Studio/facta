import type { SettingsReads } from "../../core/ports/index.ts";
import type { SqliteDriver } from "./driver.ts";
import { OP_COLUMNS, rowToOp, type OpRow } from "./rows.ts";

/**
 * The value of the highest-order-key GroupSetting{history}; null when none exists. The same
 * last-writer rule as reduceGroup, written here so the adapter never imports it.
 */
export function createSettingsReads(db: SqliteDriver): SettingsReads {
  const latest = db.prepare(
    `SELECT ${OP_COLUMNS} FROM ops WHERE op_type = 'group-setting/v1'
     ORDER BY hlc DESC, device_id DESC, op_id DESC LIMIT 1`,
  );
  return {
    historyRetention: async () => {
      const row = latest.get<OpRow>();
      if (row === undefined) return null;
      const { structure } = rowToOp(row);
      return structure.type === "group-setting/v1" ? structure.value : null;
    },
  };
}
