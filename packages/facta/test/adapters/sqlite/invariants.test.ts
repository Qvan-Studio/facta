import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SqliteDriver } from "../../../src/adapters/sqlite/driver.ts";
import { createSqliteStore } from "../../../src/adapters/sqlite/index.ts";
import type { Store } from "../../../src/core/ports/index.ts";
import { apply } from "../../contract/harness.ts";
import { remember, resetOpBuilders } from "../../support/ops.ts";
import { allProblems } from "../../support/sqlite-invariants.ts";
import { openRaw, vecTableNames } from "../../support/sqlite-raw.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { TEST_FINGERPRINT, unitVector } from "../../support/vectors.ts";

// The consistency property test (test/property) trusts these checks; this proves each one can fail.
describe("invariant checks", () => {
  const tempDir = useTempDirs();
  let store: Store;
  let raw: SqliteDriver;
  beforeEach(async () => {
    resetOpBuilders();
    const path = join(await tempDir(), "facta.db");
    store = await createSqliteStore({ path });
    raw = openRaw(path);
    const r = remember({ text: "Use pnpm in this repo" });
    await apply(store, r);
    await store.vectors.set(r.opId, TEST_FINGERPRINT, unitVector({ 0: 1 }));
  });
  afterEach(async () => {
    raw.close();
    await store.close();
  });

  it("finds no problem in a consistent store", () => {
    expect(allProblems(raw)).toEqual([]);
  });

  it("flags an FTS entry with no searchable row (I1)", () => {
    raw.prepare("INSERT INTO memories_fts (rowid, text, tags) VALUES (9999, 'ghost', '[]')").run();
    expect(allProblems(raw).join("\n")).toMatch(/I1/);
  });

  it("flags a vec0 row with no vector_rows row (I3)", () => {
    raw.prepare("DELETE FROM vector_rows").run();
    expect(allProblems(raw).join("\n")).toMatch(/I3/);
  });

  it("flags a vector whose searchable flag disagrees with its memory (I2)", () => {
    const [table] = vecTableNames(raw);
    raw.prepare(`UPDATE ${table ?? ""} SET searchable = 0`).run();
    expect(allProblems(raw).join("\n")).toMatch(/I2/);
  });

  it("flags a vector whose memory lost its content (I2/I4)", () => {
    raw.exec("PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON");
    raw.prepare("UPDATE memories SET text = NULL, scope = NULL, kind = NULL, tags = NULL, origin = NULL").run();
    expect(allProblems(raw).join("\n")).toMatch(/I2\/I4/);
  });

  it("flags a dangling foreign key (I6)", () => {
    raw.exec("PRAGMA foreign_keys = OFF");
    raw.prepare("INSERT INTO vector_rows (fingerprint, memory_seq) VALUES ('nope', 123)").run();
    expect(allProblems(raw).join("\n")).toMatch(/I6/);
  });
});
