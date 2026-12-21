import { createMemoryStore } from "../../../src/adapters/memory/index.ts";
import { runStoreContract } from "../../contract/store.contract.ts";

runStoreContract(() => Promise.resolve(createMemoryStore()));
