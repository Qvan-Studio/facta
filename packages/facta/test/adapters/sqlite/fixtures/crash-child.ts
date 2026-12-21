/*
 * Child process for crash.test.ts. Usage: node crash-child.ts <dbPath> <mode>
 * It writes a marker line to stdout, then blocks forever so the parent can SIGKILL it at a known
 * point: inside a transaction, right after a commit, or inside a migration.
 */
import { writeSync } from "node:fs";
import { openNodeDriver } from "../../../../src/adapters/sqlite/driver-node.ts";
import { createSqliteStore } from "../../../../src/adapters/sqlite/index.ts";
import { migrate } from "../../../../src/adapters/sqlite/migrate.ts";
import { MIGRATIONS } from "../../../../src/adapters/sqlite/migrations/index.ts";
import { applyConnectionPragmas } from "../../../../src/adapters/sqlite/pragmas.ts";
import { remember, resetOpBuilders, revise } from "../../../support/ops.ts";
import { crashMigration } from "./crash-migration.ts";

function blockForever(marker: string): never {
  writeSync(1, `${marker}\n`);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  throw new Error("unreachable");
}

function threeOps() {
  resetOpBuilders();
  const first = remember({ text: "first made-up memory" });
  const second = revise(first.opId, { text: "second made-up memory" });
  const third = remember({ text: "third made-up memory" });
  return [first, second, third] as const;
}

const [dbPath, mode] = process.argv.slice(2);
if (dbPath === undefined) throw new Error("usage: crash-child.ts <dbPath> <mode>");

if (mode === "in-tx") {
  const store = await createSqliteStore({ path: dbPath });
  await store.transact((tx) => {
    threeOps().forEach((op) => tx.ops.append(op));
    blockForever("IN_TX");
  });
} else if (mode === "committed") {
  const store = await createSqliteStore({ path: dbPath });
  await store.transact((tx) => threeOps().map((op) => tx.ops.append(op)));
  blockForever("COMMITTED");
} else if (mode === "in-migration") {
  const db = openNodeDriver(dbPath);
  applyConnectionPragmas(db);
  migrate(db, [...MIGRATIONS, crashMigration(() => blockForever("IN_MIGRATION"))], Date.now);
} else {
  throw new Error(`unknown mode: ${String(mode)}`);
}
