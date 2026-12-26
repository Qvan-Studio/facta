import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SqliteDriver } from "../../../src/adapters/sqlite/driver.ts";
import { openNodeDriver } from "../../../src/adapters/sqlite/driver-node.ts";
import {
  MigrationError,
  migrate,
  SchemaTooNewError,
  type Migration,
} from "../../../src/adapters/sqlite/migrate.ts";
import { MIGRATIONS } from "../../../src/adapters/sqlite/migrations/index.ts";
import { applyConnectionPragmas } from "../../../src/adapters/sqlite/pragmas.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const NOW = 1_700_000_000_000;
const now = (): number => NOW;

interface SchemaRow {
  readonly type: string;
  readonly name: string;
  readonly sql: string | null;
}

function schemaDump(db: SqliteDriver): SchemaRow[] {
  return db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all<SchemaRow>();
}

function tableNames(db: SqliteDriver): string[] {
  return db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all<{ name: string }>()
    .map((r) => r.name);
}

function appliedVersions(db: SqliteDriver): number[] {
  return db
    .prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all<{ version: number }>()
    .map((r) => r.version);
}

describe("migrations", () => {
  const tempDir = useTempDirs();
  const opened: SqliteDriver[] = [];
  afterEach(() => {
    opened.splice(0).forEach((db) => db.close());
  });
  async function openAt(path: string): Promise<SqliteDriver> {
    const db = openNodeDriver(path);
    opened.push(db);
    applyConnectionPragmas(db);
    return db;
  }
  async function freshPath(): Promise<string> {
    return join(await tempDir(), "t.db");
  }

  it("lists contiguous versions starting at 1 with unique names", () => {
    expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
    expect(new Set(MIGRATIONS.map((m) => m.name)).size).toBe(MIGRATIONS.length);
  });

  it("creates the complete schema", async () => {
    const db = await openAt(await freshPath());
    migrate(db, MIGRATIONS, now);
    expect(tableNames(db)).toEqual(
      expect.arrayContaining([
        "chains",
        "extraction_jobs",
        "memories",
        "memories_fts",
        "meta",
        "op_targets",
        "ops",
        "schema_migrations",
        "scopes",
        "sync_content_gone",
        "sync_envelope",
        "sync_frontier",
        "sync_ignored",
        "sync_kv",
        "sync_pending",
        "sync_push_state",
        "sync_rejected",
        "sync_relay_delete",
        "usage",
        "vec_indexes",
        "vector_rows",
      ]),
    );
    expect(db.prepare("SELECT version, name, applied_at FROM schema_migrations").all()).toEqual([
      { version: 1, name: "initial", applied_at: NOW },
      { version: 2, name: "extraction-jobs", applied_at: NOW },
      { version: 3, name: "sync", applied_at: NOW },
      { version: 4, name: "retention", applied_at: NOW },
      { version: 5, name: "sync-ignored", applied_at: NOW },
    ]);
  });

  it("queues what was forgotten or trimmed before retention existed, and removes its sealed content", async () => {
    const db = await openAt(await freshPath());
    migrate(db, MIGRATIONS.slice(0, 3), now);
    const op = db.prepare(
      `INSERT INTO ops (op_id, hlc, device_id, op_type, is_group, structure, content, body_dropped, received_at)
       VALUES (?, ?, 'made-up-device', 'remember/v1', 0, '{}', NULL, ?, 0)`,
    );
    const version = db.prepare(
      `INSERT INTO memories (id, component_root, hlc, device_id, created_at, source, status, fork_demoted, pinned,
                             forgotten_by, trimmed_by)
       VALUES (?, ?, ?, 'made-up-device', 0, 'agent', ?, 0, 0, ?, ?)`,
    );
    const envelope = db.prepare("INSERT INTO sync_envelope (op_id, header, structure, content) VALUES (?, '{}', x'01', x'02')");
    for (const [id, dropped] of [["forgotten", 1], ["trimmed", 1], ["kept", 0]] as const) {
      op.run(id, id, dropped);
      envelope.run(id);
    }
    version.run("forgotten", "forgotten", "1", "forgotten", "the-forget", null);
    version.run("trimmed", "trimmed", "2", "superseded", null, "the-trim");
    version.run("kept", "kept", "3", "live", null, null);

    migrate(db, MIGRATIONS, now);

    expect(db.prepare("SELECT op_id, reason_op_id, sent_at FROM sync_relay_delete ORDER BY op_id").all()).toEqual([
      { op_id: "forgotten", reason_op_id: "the-forget", sent_at: null },
      { op_id: "trimmed", reason_op_id: "the-trim", sent_at: null },
    ]);
    expect(db.prepare("SELECT op_id FROM sync_envelope WHERE content IS NOT NULL").all()).toEqual([{ op_id: "kept" }]);
  });

  it("applies each migration once: a second open leaves the schema and the rows identical", async () => {
    const path = await freshPath();
    const first = await openAt(path);
    migrate(first, MIGRATIONS, now);
    const dump = schemaDump(first);
    const rows = first.prepare("SELECT * FROM schema_migrations ORDER BY version").all();
    first.close();
    opened.length = 0;

    const second = await openAt(path);
    migrate(second, MIGRATIONS, () => NOW + 5000);

    expect(schemaDump(second)).toEqual(dump);
    expect(second.prepare("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(rows);
    expect(rows).toHaveLength(MIGRATIONS.length);
  });

  it("applies only the pending migrations to a database that is behind", async () => {
    const db = await openAt(await freshPath());
    migrate(db, MIGRATIONS, now);
    const next = MIGRATIONS.length + 1;
    const later: Migration = { version: next, name: "later", up: (d) => d.exec("CREATE TABLE later (x INTEGER) STRICT") };

    migrate(db, [...MIGRATIONS, later], () => NOW + 1);

    expect(appliedVersions(db)).toEqual([...MIGRATIONS.map((m) => m.version), next]);
    expect(tableNames(db)).toContain("later");
  });

  it("rolls back a migration that throws halfway: no table, no schema_migrations row", async () => {
    const db = await openAt(await freshPath());
    migrate(db, MIGRATIONS, now);
    const broken: Migration = {
      version: MIGRATIONS.length + 1,
      name: "broken",
      up(d) {
        d.exec("CREATE TABLE half_done (x INTEGER) STRICT");
        throw new Error("boom");
      },
    };

    const failure = (() => {
      try {
        migrate(db, [...MIGRATIONS, broken], now);
      } catch (error) {
        return error;
      }
      return null;
    })();

    expect(failure).toBeInstanceOf(MigrationError);
    expect((failure as MigrationError).version).toBe(MIGRATIONS.length + 1);
    expect((failure as MigrationError).cause).toMatchObject({ message: "boom" });
    expect(tableNames(db)).not.toContain("half_done");
    expect(appliedVersions(db)).toEqual(MIGRATIONS.map((m) => m.version));
    expect(db.inTransaction()).toBe(false);
  });

  it("throws SchemaTooNewError for a file written by a newer Facta, and changes nothing", async () => {
    const db = await openAt(await freshPath());
    migrate(db, MIGRATIONS, now);
    db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
      MIGRATIONS.length + 1,
      "from-the-future",
      NOW,
    );
    const dump = schemaDump(db);

    const failure = (() => {
      try {
        migrate(db, MIGRATIONS, now);
      } catch (error) {
        return error;
      }
      return null;
    })();

    expect(failure).toBeInstanceOf(SchemaTooNewError);
    const error = failure as SchemaTooNewError;
    expect(error.fileVersion).toBe(MIGRATIONS.length + 1);
    expect(error.knownVersion).toBe(MIGRATIONS.length);
    expect(error.message).toContain("npx --ignore-scripts @qvan-studio/facta upgrade");
    expect(schemaDump(db)).toEqual(dump);
  });

  it("rejects a migration list that is not contiguous from 1", async () => {
    const db = await openAt(await freshPath());
    const gap: Migration = { version: MIGRATIONS.length + 2, name: "gap", up: () => undefined };
    expect(() => migrate(db, [...MIGRATIONS, gap], now)).toThrow(/contiguous/);
  });
});

describe("applyConnectionPragmas", () => {
  const tempDir = useTempDirs();
  it("sets WAL, FULL synchronous, foreign keys, a 5 s busy timeout, secure_delete and memory mapping", async () => {
    const db = openNodeDriver(join(await tempDir(), "t.db"));
    try {
      applyConnectionPragmas(db);
      const pragma = (name: string): unknown => Object.values(db.prepare(`PRAGMA ${name}`).get<object>() ?? {})[0];
      expect(pragma("journal_mode")).toBe("wal");
      expect(pragma("synchronous")).toBe(2); // FULL
      expect(pragma("foreign_keys")).toBe(1);
      expect(pragma("busy_timeout")).toBe(5000);
      expect(pragma("secure_delete")).toBe(1);
      expect(pragma("mmap_size")).toBe(256 * 1024 * 1024); // 0 when this SQLite was built without it
    } finally {
      db.close();
    }
  });
});
