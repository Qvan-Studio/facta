import { describe, it } from "vitest";
import { forgetConcurrentRevise, forgetOverSync } from "./scenarios.ts";
import { useDevices } from "./support.ts";

describe("forget over sync", () => {
  const devices = useDevices();

  it("removes the content on both devices and the relay, and a new device never refetches it", async () => {
    await forgetOverSync(await devices.pair(), devices.device);
  });

  it("drops and deletes a version made while another device was forgetting the chain", async () => {
    await forgetConcurrentRevise(await devices.pair());
  });
});
