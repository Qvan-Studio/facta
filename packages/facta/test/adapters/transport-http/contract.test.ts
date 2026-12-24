import { describe } from "vitest";
import { runTransportContract } from "../../contract/transport.contract.ts";
import { httpTransport, useRelays } from "../../support/relay.ts";

describe("HTTP transport against the relay", () => {
  const relay = useRelays();
  runTransportContract(async (world) =>
    httpTransport({
      baseUrl: (await relay()).url,
      syncGroupId: world.syncGroupId,
      deviceId: world.device.publicKey,
      sign: world.device.sign,
    }),
  );
});
