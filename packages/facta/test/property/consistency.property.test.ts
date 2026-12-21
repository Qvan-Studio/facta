import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { describe, it } from "vitest";
import { createMemoryStore } from "../../src/adapters/memory/index.ts";
import { createSqliteStore } from "../../src/adapters/sqlite/index.ts";
import { commandsArb, FINGERPRINTS } from "../support/consistency/commands.ts";
import { newWorld, runCommands } from "../support/consistency/run.ts";
import { fcParams } from "../support/fc.ts";
import { resetOpBuilders } from "../support/ops.ts";
import { openRaw } from "../support/sqlite-raw.ts";

const PROPERTY_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_RUNS = 200; // `bun run test:property` raises it to 1,000

describe("SQLite store consistency", () => {
  it(
    "keeps the FTS index, the vector tables and the memory rows in agreement after any command sequence",
    async () => {
      await fc.assert(
        fc.asyncProperty(commandsArb, async (commands) => {
          resetOpBuilders();
          const dir = await mkdtemp(join(tmpdir(), "facta-consistency-"));
          const path = join(dir, "facta.db");
          const store = await createSqliteStore({ path, vectorIndex: FINGERPRINTS[0] });
          const raw = openRaw(path);
          try {
            await runCommands(newWorld(store, createMemoryStore(), raw), commands);
          } finally {
            raw.close();
            await store.close();
            await rm(dir, { recursive: true, force: true });
          }
        }),
        fcParams(process.env, DEFAULT_RUNS),
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
