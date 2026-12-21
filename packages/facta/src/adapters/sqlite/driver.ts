/*
 * The seam between the SQLite adapter and a SQLite binding. Types only: the one binding that
 * ships (node:sqlite, chosen by #2, see docs/design.md "Decisions") lives in driver-node.ts, and
 * a fallback binding would add a sibling driver-*.ts with the same shape. Everything above the
 * driver is synchronous, because a `transact` callback is.
 */

export type SqlValue = null | number | bigint | string | Uint8Array;

export interface RunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}

export interface SqliteStatement {
  run(...params: readonly SqlValue[]): RunResult;
  get<T>(...params: readonly SqlValue[]): T | undefined;
  all<T>(...params: readonly SqlValue[]): T[];
}

export interface SqliteDriver {
  exec(sql: string): void;
  /** Implementations cache statements by SQL text. */
  prepare(sql: string): SqliteStatement;
  /** True between a successful BEGIN and the COMMIT or ROLLBACK (SQLite may end it on its own). */
  inTransaction(): boolean;
  close(): void;
}
