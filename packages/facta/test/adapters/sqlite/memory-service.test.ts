import { join } from "node:path";
import { describe } from "vitest";
import { createSqliteStore } from "../../../src/adapters/sqlite/index.ts";
import { runMemoryServiceContract } from "../../contract/memory-service.contract.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

describe("SQLite memory service", () => {
  const tempDir = useTempDirs();
  runMemoryServiceContract("sqlite", async () =>
    createSqliteStore({
      path: join(await tempDir(), "facta.db"),
      vectorIndex: { fingerprint: "fake-bow|768|v1", dimensions: 768 },
    }),
  );
});
