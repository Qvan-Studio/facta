import type { SqliteDriver } from "../../src/adapters/sqlite/driver.ts";
import { readVectors } from "./sqlite-raw.ts";

/*
 * The consistency invariants of the SQLite store (I1-I4 and I6; I5, "unchanged content keeps its
 * vector bytes", needs two snapshots and lives in the property test). Each returns a list of
 * problems, empty when it holds, so a failure names what broke.
 */

interface SearchableRow {
  readonly seq: number;
  readonly scope: string | null;
  readonly searchable: number;
  readonly has_text: number;
}

const MEMORY_FACTS = `
  SELECT m.seq, m.scope, (m.status = 'live' AND m.text IS NOT NULL) AS searchable, (m.text IS NOT NULL) AS has_text
  FROM memories m`;

const ints = (rows: readonly { seq: number }[]): number[] => rows.map((r) => r.seq).sort((a, b) => a - b);

/** I1: the FTS index is consistent and indexes exactly the searchable rows. I4 (FTS half): none without content. */
export function ftsProblems(db: SqliteDriver): string[] {
  const problems: string[] = [];
  try {
    // The plain form: with rank 1 FTS5 compares with every row of the content table and calls the
    // partial (searchable-only) index malformed.
    db.exec("INSERT INTO memories_fts (memories_fts) VALUES ('integrity-check')");
  } catch (error) {
    problems.push(`I1 fts integrity-check failed: ${String(error)}`);
  }
  const indexed = ints(db.prepare("SELECT id AS seq FROM memories_fts_docsize").all<{ seq: number }>());
  const searchable = ints(
    db.prepare("SELECT seq FROM memories WHERE status = 'live' AND text IS NOT NULL").all<{ seq: number }>(),
  );
  if (JSON.stringify(indexed) !== JSON.stringify(searchable)) {
    problems.push(`I1/I4 fts rowids ${JSON.stringify(indexed)} != searchable seqs ${JSON.stringify(searchable)}`);
  }
  return problems;
}

/** I2 (every vector row has content; scope_id and searchable follow the memory row) and I3
 *  (vector_rows and the vec0 tables hold the same pairs), which also gives I4 for vectors. */
export function vectorProblems(db: SqliteDriver): string[] {
  const problems: string[] = [];
  const facts = new Map(db.prepare(MEMORY_FACTS).all<SearchableRow>().map((row) => [row.seq, row]));
  const scopeIds = new Map(
    db.prepare("SELECT name, scope_id FROM scopes").all<{ name: string; scope_id: number }>().map((r) => [r.name, r.scope_id]),
  );
  const vectors = readVectors(db);
  for (const v of vectors) {
    const row = facts.get(v.seq);
    if (row === undefined || row.has_text === 0 || row.scope === null) {
      problems.push(`I2/I4 vector (${v.fingerprint}, ${v.seq}) has no memory content`);
      continue;
    }
    if (v.scopeId !== scopeIds.get(row.scope)) problems.push(`I2 vector (${v.fingerprint}, ${v.seq}) scope_id ${v.scopeId}`);
    if (v.searchable !== row.searchable) problems.push(`I2 vector (${v.fingerprint}, ${v.seq}) searchable ${v.searchable}`);
  }
  const inTables = vectors.map((v) => `${v.fingerprint}#${v.seq}`).sort();
  const inRegistry = db
    .prepare("SELECT fingerprint, memory_seq FROM vector_rows")
    .all<{ fingerprint: string; memory_seq: number }>()
    .map((r) => `${r.fingerprint}#${r.memory_seq}`)
    .sort();
  if (JSON.stringify(inTables) !== JSON.stringify(inRegistry)) {
    problems.push(`I3 vec0 tables ${JSON.stringify(inTables)} != vector_rows ${JSON.stringify(inRegistry)}`);
  }
  return problems;
}

/** I6: the file is sound and every foreign key holds. */
export function fileProblems(db: SqliteDriver): string[] {
  const problems: string[] = [];
  const integrity = db.prepare("PRAGMA integrity_check").get<{ integrity_check: string }>()?.integrity_check;
  if (integrity !== "ok") problems.push(`I6 integrity_check: ${String(integrity)}`);
  const broken = db.prepare("PRAGMA foreign_key_check").all();
  if (broken.length > 0) problems.push(`I6 foreign_key_check: ${JSON.stringify(broken)}`);
  return problems;
}

export function allProblems(db: SqliteDriver): string[] {
  return [...ftsProblems(db), ...vectorProblems(db), ...fileProblems(db)];
}
