import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openSqliteExtractionQueue } from "../../../src/adapters/sqlite/extraction-queue.ts";
import { createSqliteStore } from "../../../src/adapters/sqlite/index.ts";
import { runExtractionQueueContract } from "../../contract/extraction-queue.contract.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

describe("SQLite extraction queue", () => {
  const tempDir = useTempDirs();
  runExtractionQueueContract(async () => openSqliteExtractionQueue({ path: join(await tempDir(), "facta.db") }));

  it("shares the store's database file and keeps jobs across a reopen", async () => {
    const path = join(await tempDir(), "facta.db");
    const store = await createSqliteStore({ path });
    const first = await openSqliteExtractionQueue({ path });
    await first.enqueue({
      id: "0190a000-0000-7000-8000-000000000001", sessionId: "s", transcriptPath: "/work/s.jsonl",
      repoScope: "global", repoRoot: "/work", notBefore: 0, now: 0,
    });
    await first.close();
    const second = await openSqliteExtractionQueue({ path });
    expect(await second.counts(0)).toMatchObject({ queued: 1 });
    await second.close();
    await store.close();
  });
});
