import { describe, it } from "vitest";
import { forgetConcurrentRevise, forgetOverSync, keeperAcrossDevices } from "../../app/retention/scenarios.ts";
import { device, pairOn } from "../../app/retention/support.ts";
import type { Connect } from "../../app/sync/replica.ts";
import { httpTransport, useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

describe("retention over the real relay", () => {
  const relays = useRelays();
  const tempDir = useTempDirs();

  const connectTo = async (): Promise<Connect> => {
    const { url } = await relays();
    return ({ deviceId, syncGroupId, crypto }) =>
      httpTransport({ baseUrl: url, syncGroupId, deviceId, sign: (message) => crypto.sign(message) });
  };

  it.each(["push", "pull"] as const)("keeps what A recalled offline, A coming back with a %s", async (first) => {
    await keeperAcrossDevices(await pairOn(tempDir, await connectTo()), first);
  });

  it("forgets on both devices, and a new device never refetches", async () => {
    const connect = await connectTo();
    await forgetOverSync(await pairOn(tempDir, connect), async () => device(await tempDir(), connect));
  });

  it("forgets a concurrent revision", async () => {
    await forgetConcurrentRevise(await pairOn(tempDir, await connectTo()));
  });
});
