import { afterEach, describe, expect, it } from "vitest";
import { openNodeDriver } from "../../../src/adapters/sqlite/driver-node.ts";
import { toFtsMatch } from "../../../src/adapters/sqlite/fts-query.ts";

describe("toFtsMatch", () => {
  it("quotes each lowercased token and joins them with OR", () => {
    expect(toFtsMatch("Use PNPM here")).toBe('"use" OR "pnpm" OR "here"');
  });

  it("de-duplicates tokens, keeping the first occurrence", () => {
    expect(toFtsMatch("pnpm PNPM pnpm tooling")).toBe('"pnpm" OR "tooling"');
  });

  it("keeps the first 32 distinct tokens", () => {
    const text = Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ");
    const match = toFtsMatch(text) ?? "";
    expect(match.split(" OR ")).toHaveLength(32);
    expect(match).toContain('"w31"');
    expect(match).not.toContain('"w32"');
  });

  it("splits on punctuation and keeps letters and digits of any script", () => {
    expect(toFtsMatch("snake_case kebab-case v2.0 über 日本語")).toBe(
      '"snake" OR "case" OR "kebab" OR "v2" OR "0" OR "über" OR "日本語"',
    );
  });

  it.each(["", "   ", '"', "-", "*", ":", "()", "😀😀", "\n\t"])("returns null for %j (no tokens)", (text) => {
    expect(toFtsMatch(text)).toBeNull();
  });

  describe("against a real FTS5 table", () => {
    const dbs: ReturnType<typeof openNodeDriver>[] = [];
    afterEach(() => dbs.splice(0).forEach((db) => db.close()));

    function scratch() {
      const db = openNodeDriver(":memory:");
      dbs.push(db);
      db.exec("CREATE VIRTUAL TABLE t USING fts5(text, tags, tokenize = 'porter unicode61 remove_diacritics 2')");
      db.prepare("INSERT INTO t (text, tags) VALUES (?, ?)").run("Use pnpm in this repo", "tooling");
      return db;
    }

    it.each([
      '"pnpm" OR NOT -x*',
      "pnpm AND (",
      "NEAR(a b)",
      "col:val *",
      '"',
      "text: pnpm",
      "pnpm -tooling",
      "a OR OR b",
      "NOT",
      "{text}: x",
      "^pnpm",
    ])("parses %j in MATCH without throwing", (text) => {
      const db = scratch();
      const match = toFtsMatch(text);
      if (match === null) return;
      expect(() => db.prepare("SELECT rowid FROM t WHERE t MATCH ?").all(match)).not.toThrow();
    });

    it("treats FTS syntax words as plain words", () => {
      const db = scratch();
      const match = toFtsMatch("NOT pnpm");
      expect(db.prepare("SELECT rowid FROM t WHERE t MATCH ?").all(match ?? "")).toHaveLength(1);
      // The tag column is searched too, as a plain word.
      expect(db.prepare("SELECT rowid FROM t WHERE t MATCH ?").all(toFtsMatch("tooling") ?? "")).toHaveLength(1);
    });
  });
});
