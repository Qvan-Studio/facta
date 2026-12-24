import { describe } from "vitest";
import { createMemoryExtractionQueue } from "../../../src/adapters/memory/extraction-queue.ts";
import { runExtractionQueueContract } from "../../contract/extraction-queue.contract.ts";

describe("in-memory extraction queue", () => {
  runExtractionQueueContract(async () => createMemoryExtractionQueue());
});
