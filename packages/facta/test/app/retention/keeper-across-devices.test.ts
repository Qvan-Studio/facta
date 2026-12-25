import { describe, it } from "vitest";
import { keeperAcrossDevices } from "./scenarios.ts";
import { useDevices } from "./support.ts";

describe("keeper rule across devices", () => {
  const devices = useDevices();

  it.each(["push", "pull"] as const)("keeps what A recalled offline when A comes back with a %s first", async (first) => {
    await keeperAcrossDevices(await devices.pair(), first);
  });
});
