import { describe, expect, it } from "vitest";
import type { SqliteDriver } from "../../../src/adapters/sqlite/driver.ts";
import { applyConnectionPragmas } from "../../../src/adapters/sqlite/pragmas.ts";

function recordingDriver(): { driver: SqliteDriver; sql: string[] } {
  const sql: string[] = [];
  const driver: SqliteDriver = {
    exec: (text) => void sql.push(text),
    prepare: () => {
      throw new Error("not used");
    },
    inTransaction: () => false,
    close: () => undefined,
  };
  return { driver, sql };
}

describe("applyConnectionPragmas", () => {
  // Switching to WAL needs a lock. With busy_timeout set first, a second process opening the
  // same new file waits up to 5 s instead of failing at once with SQLITE_BUSY.
  it("sets busy_timeout before journal_mode", () => {
    const { driver, sql } = recordingDriver();
    applyConnectionPragmas(driver);
    const all = sql.join("\n");
    expect(all.indexOf("busy_timeout")).toBeGreaterThanOrEqual(0);
    expect(all.indexOf("busy_timeout")).toBeLessThan(all.indexOf("journal_mode"));
  });
});
