import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SqliteDriver } from "../../../src/adapters/sqlite/driver.ts";
import {
  checkSqliteVersion,
  MIN_SQLITE_VERSION,
  openNodeDatabase,
  openNodeDriver,
} from "../../../src/adapters/sqlite/driver-node.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

describe("openNodeDriver", () => {
  const tempDir = useTempDirs();
  const opened: SqliteDriver[] = [];
  afterEach(() => {
    opened.splice(0).forEach((db) => db.close());
  });
  async function open(opts?: Parameters<typeof openNodeDriver>[1]): Promise<SqliteDriver> {
    const db = openNodeDriver(join(await tempDir(), "t.db"), opts);
    opened.push(db);
    return db;
  }

  it("opens a file database with sqlite-vec loaded", async () => {
    const db = await open();
    const row = db.prepare("SELECT vec_version() AS v").get<{ v: string }>();
    expect(row?.v).toMatch(/^v\d+\.\d+\.\d+/);
  });

  it("runs, gets and alls with positional parameters and reports changes", async () => {
    const db = await open();
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, blob BLOB)");
    const insert = db.prepare("INSERT INTO t (name, blob) VALUES (?, ?)");
    const first = insert.run("a", new Uint8Array([1, 2]));
    insert.run("b", null);
    expect(first.changes).toBe(1);
    expect(db.prepare("SELECT name FROM t ORDER BY id").all<{ name: string }>().map((r) => r.name)).toEqual(["a", "b"]);
    expect(db.prepare("SELECT name FROM t WHERE id = ?").get<{ name: string }>(99)).toBeUndefined();
  });

  it("returns the same statement object for the same SQL text", async () => {
    const db = await open();
    expect(db.prepare("SELECT 1")).toBe(db.prepare("SELECT 1"));
  });

  it("reports inTransaction() between BEGIN and COMMIT", async () => {
    const db = await open();
    expect(db.inTransaction()).toBe(false);
    db.exec("BEGIN IMMEDIATE");
    expect(db.inTransaction()).toBe(true);
    db.exec("COMMIT");
    expect(db.inTransaction()).toBe(false);
  });

  it("refuses the SQL load_extension function", async () => {
    const db = await open();
    expect(() => db.exec("SELECT load_extension('./does-not-exist')")).toThrow(/not authorized/);
  });

  // allowExtension enables the loadExtension() method (sqlite-vec uses it), not the SQL function.
  // Without enableLoadExtension(false) the method would try to dlopen the file and fail with
  // ERR_LOAD_SQLITE_EXTENSION instead; ERR_INVALID_STATE proves loading is switched off.
  it("refuses loadExtension() once sqlite-vec is loaded", async () => {
    const db = openNodeDatabase(join(await tempDir(), "raw.db"));
    try {
      expect(() => db.loadExtension("./does-not-exist")).toThrow(
        expect.objectContaining({ code: "ERR_INVALID_STATE" }),
      );
    } finally {
      db.close();
    }
  });

  it("applies no Facta PRAGMAs: journal mode stays at the SQLite default", async () => {
    const db = await open();
    expect(db.prepare("PRAGMA journal_mode").get<{ journal_mode: string }>()?.journal_mode).toBe("delete");
  });

  it("throws a clear error when the SQLite version is below the minimum", async () => {
    await expect(open({ minSqliteVersion: "99.0.0" })).rejects.toThrow(/SQLite 99\.0\.0 or newer/);
  });
});

describe("checkSqliteVersion", () => {
  it.each(["3.42.0", "3.42.1", "3.53.4", "4.0.0"])("accepts %s", (version) => {
    expect(() => checkSqliteVersion(version, MIN_SQLITE_VERSION)).not.toThrow();
  });
  it.each(["3.41.2", "3.9.9", "2.99.0"])("rejects %s and names both versions", (version) => {
    expect(() => checkSqliteVersion(version, MIN_SQLITE_VERSION)).toThrow(
      new RegExp(`${MIN_SQLITE_VERSION.replaceAll(".", "\\.")}.*${version.replaceAll(".", "\\.")}`),
    );
  });
  it("compares numerically, not as strings (3.10.0 is newer than 3.9.0)", () => {
    expect(() => checkSqliteVersion("3.10.0", "3.9.0")).not.toThrow();
  });
});
