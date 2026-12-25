import { describe } from "vitest";
import { atomicityContract } from "./memory-service/atomicity.ts";
import { contextContract } from "./memory-service/context.ts";
import { forgetContract } from "./memory-service/forget.ts";
import type { MakeStore } from "./memory-service/harness.ts";
import { historyExportContract } from "./memory-service/history-export.ts";
import { pinContract } from "./memory-service/pin.ts";
import { pruneContract } from "./memory-service/prune.ts";
import { recallContract } from "./memory-service/recall.ts";
import { rememberContract } from "./memory-service/remember.ts";
import { rememberExtractedContract } from "./memory-service/remember-extracted.ts";
import { trimContract } from "./memory-service/trim.ts";
import { updateContract } from "./memory-service/update.ts";
import { vectorsContract } from "./memory-service/vectors.ts";

/**
 * Every Store adapter must pass the memory service through this suite. It asserts through
 * `MemoryService` results and port reads only (never adapter internals), so the SQLite store
 * (#16) runs it unchanged.
 */
export function runMemoryServiceContract(name: string, makeStore: MakeStore): void {
  describe(`MemoryService contract (${name})`, () => {
    rememberContract(makeStore);
    rememberExtractedContract(makeStore);
    updateContract(makeStore);
    forgetContract(makeStore);
    pinContract(makeStore);
    historyExportContract(makeStore);
    atomicityContract(makeStore);
    vectorsContract(makeStore);
    recallContract(makeStore);
    contextContract(makeStore);
    pruneContract(makeStore);
    trimContract(makeStore);
  });
}
