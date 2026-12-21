/*
 * Child process for crash.test.ts. Usage: node crash-child.ts <dbPath> <mode>
 * It writes a marker line to stdout, then blocks forever so the parent can SIGKILL it at a known
 * point: inside a transaction, right after a commit, inside a migration, inside the reduce step
 * of a transaction, or inside a vector write.
 */
import { writeSync } from "node:fs";
import { applyOpsInTx } from "../../../../src/app/apply-ops.ts";
import { openNodeDriver } from "../../../../src/adapters/sqlite/driver-node.ts";
import { createSqliteStore } from "../../../../src/adapters/sqlite/index.ts";
import { migrate } from "../../../../src/adapters/sqlite/migrate.ts";
import { MIGRATIONS } from "../../../../src/adapters/sqlite/migrations/index.ts";
import { applyConnectionPragmas } from "../../../../src/adapters/sqlite/pragmas.ts";
import { remember, resetOpBuilders, revise } from "../../../support/ops.ts";
import { TEST_FINGERPRINT, unitVector } from "../../../support/vectors.ts";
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
} else if (mode === "in-tx-reduce") {
  // A Remember appended and reduced (memories, chains and the FTS index written), then killed.
  const store = await createSqliteStore({ path: dbPath });
  await store.transact((tx) => {
    resetOpBuilders();
    applyOpsInTx(tx, [remember({ text: "reduced made-up memory" })]);
    blockForever("IN_TX_REDUCE");
  });
} else if (mode === "in-tx-revise") {
  // A committed memory with a vector, then a Revise reduced inside a transaction, then killed:
  // the reduce flips the old version's vector to not searchable, which must roll back too.
  const store = await createSqliteStore({ path: dbPath });
  resetOpBuilders();
  const first = remember({ text: "first made-up memory" });
  await store.transact((tx) => applyOpsInTx(tx, [first]));
  await store.vectors.set(first.opId, TEST_FINGERPRINT, unitVector({ 0: 1 }));
  await store.transact((tx) => {
    applyOpsInTx(tx, [revise(first.opId, { text: "second made-up memory" })]);
    blockForever("IN_TX_REVISE");
  });
} else if (mode === "in-set" || mode === "in-set-replace") {
  // `onVectorWrite` runs after the vec0 insert and before COMMIT. "in-set-replace" lets the first
  // set commit and blocks inside the second, which replaces the stored vector.
  let writes = 0;
  const blockAt = mode === "in-set" ? 1 : 2;
  const store = await createSqliteStore({
    path: dbPath,
    onVectorWrite: () => {
      writes += 1;
      if (writes === blockAt) blockForever("IN_SET");
    },
  });
  resetOpBuilders();
  const first = remember({ text: "first made-up memory" });
  await store.transact((tx) => applyOpsInTx(tx, [first]));
  await store.vectors.set(first.opId, TEST_FINGERPRINT, unitVector({ 0: 1 }));
  await store.vectors.set(first.opId, TEST_FINGERPRINT, unitVector({ 1: 1 }));
  throw new Error("the vector write hook did not block");
} else if (mode === "in-migration") {
  const db = openNodeDriver(dbPath);
  applyConnectionPragmas(db);
  migrate(db, [...MIGRATIONS, crashMigration(() => blockForever("IN_MIGRATION"))], Date.now);
} else {
  throw new Error(`unknown mode: ${String(mode)}`);
}
