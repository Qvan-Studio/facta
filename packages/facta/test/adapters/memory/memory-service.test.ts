import { createMemoryStore } from "../../../src/adapters/memory/index.ts";
import { runMemoryServiceContract } from "../../contract/memory-service.contract.ts";

runMemoryServiceContract("memory", () => Promise.resolve(createMemoryStore()));
