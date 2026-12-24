import { describe } from "vitest";
import { createMemoryRelay } from "../../../src/adapters/transport-memory/index.ts";
import { runTransportContract } from "../../contract/transport.contract.ts";

describe("in-memory transport", () => {
  runTransportContract(async (world) =>
    createMemoryRelay().transportFor({ deviceId: world.device.publicKey, syncGroupId: world.syncGroupId }),
  );
});
