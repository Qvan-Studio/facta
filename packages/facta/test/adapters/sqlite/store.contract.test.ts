import { join } from "node:path";
import { describe } from "vitest";
import { createSqliteStore } from "../../../src/adapters/sqlite/index.ts";
import { opLogContract } from "../../contract/store/op-log.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

// Part 1 of the SQLite adapter (#15) runs only the op-log group. The materialize, reads, prune,
// search, usage/vectors and atomicity groups read `Store.memories` or need `replaceComponent`,
// so they join in #16 through runStoreContract. Each store gets a fresh temp file (not
// `:memory:`), the same code path the crash tests use.
describe("SQLite store contract (part 1)", () => {
  const tempDir = useTempDirs();
  opLogContract(async () => createSqliteStore({ path: join(await tempDir(), "facta.db") }));
});
