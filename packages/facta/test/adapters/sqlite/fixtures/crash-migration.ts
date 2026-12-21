import type { Migration } from "../../../../src/adapters/sqlite/migrate.ts";
import { MIGRATIONS } from "../../../../src/adapters/sqlite/migrations/index.ts";

/** A test-only second migration: it creates a table, then calls `afterCreate` before returning. */
export function crashMigration(afterCreate: () => void = () => undefined): Migration {
  return {
    version: MIGRATIONS.length + 1,
    name: "crash-test",
    up(db) {
      db.exec("CREATE TABLE crash_test (x INTEGER) STRICT");
      db.exec("INSERT INTO crash_test (x) VALUES (1)");
      afterCreate();
    },
  };
}

export const CRASH_TABLE = "crash_test";
