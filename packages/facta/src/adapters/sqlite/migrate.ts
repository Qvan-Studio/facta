import { npxCommand } from "../../home/npx-command.ts";
import type { SqliteDriver } from "./driver.ts";

export interface Migration {
  readonly version: number; // 1, 2, 3 ... contiguous
  readonly name: string; // 'initial'
  up(db: SqliteDriver): void; // synchronous SQL only
}

export class MigrationError extends Error {
  readonly version: number;
  constructor(version: number, name: string, cause: unknown) {
    super(`Migration ${version} (${name}) failed and was rolled back.`, { cause });
    this.name = "MigrationError";
    this.version = version;
  }
}

export class SchemaTooNewError extends Error {
  readonly fileVersion: number;
  readonly knownVersion: number;
  constructor(fileVersion: number, knownVersion: number) {
    super(
      `This database was written by a newer version of Facta (schema ${fileVersion}; this version knows ${knownVersion}). ` +
        `Run \`${npxCommand("upgrade")}\`.`,
    );
    this.name = "SchemaTooNewError";
    this.fileVersion = fileVersion;
    this.knownVersion = knownVersion;
  }
}

const CREATE_MIGRATIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT    NOT NULL,
    applied_at INTEGER NOT NULL
  ) STRICT`;

function requireContiguous(migrations: readonly Migration[]): void {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) {
      throw new Error(`Migrations must be contiguous from 1: position ${i + 1} has version ${m.version}.`);
    }
  });
}

function highestApplied(db: SqliteDriver): number {
  const row = db.prepare("SELECT max(version) AS v FROM schema_migrations").get<{ v: number | null }>();
  return row?.v ?? 0;
}

/** One migration and its schema_migrations row commit together or not at all. */
function applyOne(db: SqliteDriver, migration: Migration, now: () => number): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    // Another process may have applied it between our first look and the write lock.
    if (highestApplied(db) < migration.version) {
      migration.up(db);
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
        migration.version,
        migration.name,
        now(),
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.inTransaction()) db.exec("ROLLBACK");
    throw new MigrationError(migration.version, migration.name, error);
  }
}

/**
 * Brings the database up to the last of `migrations`. Throws SchemaTooNewError, before changing
 * anything, when the file is ahead of the code.
 */
export function migrate(db: SqliteDriver, migrations: readonly Migration[], now: () => number): void {
  requireContiguous(migrations);
  db.exec(CREATE_MIGRATIONS_TABLE);
  const known = migrations.length;
  const fileVersion = highestApplied(db);
  if (fileVersion > known) throw new SchemaTooNewError(fileVersion, known);
  for (const migration of migrations) {
    if (migration.version > fileVersion) applyOne(db, migration, now);
  }
}
