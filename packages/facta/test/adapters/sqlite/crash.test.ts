import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { SqliteDriver } from "../../../src/adapters/sqlite/driver.ts";
import { openNodeDriver } from "../../../src/adapters/sqlite/driver-node.ts";
import { createSqliteStore } from "../../../src/adapters/sqlite/index.ts";
import { migrate } from "../../../src/adapters/sqlite/migrate.ts";
import { MIGRATIONS } from "../../../src/adapters/sqlite/migrations/index.ts";
import { applyConnectionPragmas } from "../../../src/adapters/sqlite/pragmas.ts";
import { count, integrityCheck, readVectors, vecTableNames } from "../../support/sqlite-raw.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { CRASH_TABLE, crashMigration } from "./fixtures/crash-migration.ts";

const CHILD = fileURLToPath(new URL("./fixtures/crash-child.ts", import.meta.url));
const TEST_TIMEOUT_MS = 20_000;

/** A child that writes a marker line and then blocks, so it can be killed at a known point. */
describe("crash safety (SIGKILL)", () => {
  const tempDir = useTempDirs();
  const children: ChildProcess[] = [];
  const dbs: SqliteDriver[] = [];

  afterEach(async () => {
    dbs.splice(0).forEach((db) => db.close());
    await Promise.all(children.splice(0).map(killAndWait));
  });

  async function killAndWait(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGKILL");
    await exited;
  }

  /** Starts the child in `mode`, waits for `marker` on its stdout, kills it with SIGKILL. */
  async function crashAt(dbPath: string, mode: string, marker: string): Promise<void> {
    const child = spawn(process.execPath, ["--conditions=facta-source", CHILD, dbPath, mode], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    await new Promise<void>((resolve, reject) => {
      let stdout = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stdout.includes(`${marker}\n`)) resolve();
      });
      child.once("exit", (code) => reject(new Error(`child exited (${String(code)}) before ${marker}: ${stderr}`)));
    });
    await killAndWait(child);
    expect(child.signalCode).toBe("SIGKILL");
  }

  function reopen(dbPath: string): SqliteDriver {
    const db = openNodeDriver(dbPath);
    dbs.push(db);
    applyConnectionPragmas(db);
    return db;
  }

  const integrity = integrityCheck;

  it(
    "leaves ops and op_targets empty when killed inside a transact callback that appended 3 ops",
    async () => {
      const dbPath = join(await tempDir(), "facta.db");

      await crashAt(dbPath, "in-tx", "IN_TX");

      const db = reopen(dbPath);
      expect(count(db, "ops")).toBe(0);
      expect(count(db, "op_targets")).toBe(0);
      expect(integrity(db)).toBe("ok");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "keeps all 3 ops when killed right after transact resolved",
    async () => {
      const dbPath = join(await tempDir(), "facta.db");

      await crashAt(dbPath, "committed", "COMMITTED");

      const store = await createSqliteStore({ path: dbPath });
      try {
        expect((await store.ops.since({}, 10)).ops).toHaveLength(3);
      } finally {
        await store.close();
      }
      expect(integrity(reopen(dbPath))).toBe("ok");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "leaves ops, memories, chains, the FTS index and every vector table empty when killed inside a transact that reduced a Remember",
    async () => {
      const dbPath = join(await tempDir(), "facta.db");

      await crashAt(dbPath, "in-tx-reduce", "IN_TX_REDUCE");

      const db = reopen(dbPath);
      for (const table of ["ops", "op_targets", "memories", "chains", "memories_fts_docsize", "vector_rows", "vec_indexes"]) {
        expect(count(db, table), table).toBe(0);
      }
      expect(vecTableNames(db)).toEqual([]);
      expect(integrity(db)).toBe("ok");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "leaves the old version live, indexed and searchable in its vector row when killed inside a transact that reduced a Revise",
    async () => {
      const dbPath = join(await tempDir(), "facta.db");

      await crashAt(dbPath, "in-tx-revise", "IN_TX_REVISE");

      const db = reopen(dbPath);
      expect(db.prepare("SELECT status, text FROM memories").all()).toEqual([
        { status: "live", text: "first made-up memory" },
      ]);
      expect(count(db, "ops")).toBe(1);
      expect(count(db, "memories_fts_docsize")).toBe(1);
      expect(readVectors(db).map((v) => v.searchable)).toEqual([1]);
      expect(integrity(db)).toBe("ok");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "leaves neither a vector nor a vector_rows row (nor the table) when killed inside the first vectors.set",
    async () => {
      const dbPath = join(await tempDir(), "facta.db");

      await crashAt(dbPath, "in-set", "IN_SET");

      const db = reopen(dbPath);
      expect(count(db, "memories")).toBe(1); // the memory itself was committed before the set
      expect(readVectors(db)).toEqual([]);
      expect(count(db, "vector_rows")).toBe(0);
      expect(count(db, "vec_indexes")).toBe(0);
      expect(vecTableNames(db)).toEqual([]);
      expect(integrity(db)).toBe("ok");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "keeps the old vector and its vector_rows row when killed inside a vectors.set that replaces it",
    async () => {
      const dbPath = join(await tempDir(), "facta.db");

      await crashAt(dbPath, "in-set-replace", "IN_SET");

      const db = reopen(dbPath);
      const vectors = readVectors(db);
      expect(vectors).toHaveLength(1);
      expect(count(db, "vector_rows")).toBe(1);
      const bytes = new Float32Array(Uint8Array.from(Buffer.from(vectors[0]?.bytes ?? "", "hex")).buffer);
      expect([bytes[0], bytes[1]]).toEqual([1, 0]); // the first vector, unitVector({ 0: 1 })
      expect(integrity(db)).toBe("ok");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "leaves neither the table nor the schema_migrations row when killed inside a migration, and the next open applies it",
    async () => {
      const dbPath = join(await tempDir(), "facta.db");

      await crashAt(dbPath, "in-migration", "IN_MIGRATION");

      const db = reopen(dbPath);
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE name = ?").all(CRASH_TABLE);
      expect(tables).toEqual([]);
      expect(db.prepare("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual(
        MIGRATIONS.map(({ version }) => ({ version })),
      );
      expect(integrity(db)).toBe("ok");

      migrate(db, [...MIGRATIONS, crashMigration()], Date.now);

      expect(count(db, CRASH_TABLE)).toBe(1);
      expect(db.prepare("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([
        ...MIGRATIONS.map(({ version }) => ({ version })),
        { version: MIGRATIONS.length + 1 },
      ]);
    },
    TEST_TIMEOUT_MS,
  );
});
