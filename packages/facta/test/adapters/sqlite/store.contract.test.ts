import { join } from "node:path";
import { describe } from "vitest";
import { createSqliteStore } from "../../../src/adapters/sqlite/index.ts";
import { runStoreContract } from "../../contract/store.contract.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

// Every contract group on a fresh SQLite file per store (not `:memory:`), the same code path the
// crash tests use. The vector index is the 768-dimension one the contract's vectors fit.
describe("SQLite store contract", () => {
  const tempDir = useTempDirs();
  runStoreContract(async () =>
    createSqliteStore({
      path: join(await tempDir(), "facta.db"),
      vectorIndex: { fingerprint: "fake-bow|768|v1", dimensions: 768 },
    }),
  );
});
