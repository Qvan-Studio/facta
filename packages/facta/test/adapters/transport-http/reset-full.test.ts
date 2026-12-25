import { describe, expect, it } from "vitest";
import { resetDevice } from "../../../src/app/device-reset.ts";
import { reduceGroup } from "../../../src/core/reduce/reduce-group.ts";
import type { Replica } from "../../app/sync/replica.ts";
import { useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { useNearlyFull } from "./full-relay.ts";
import { partsOver, realGroup, remember, restore, serviceOver, textsOn } from "./real-group.ts";

/* A reset in a group with no room: the relay keeps none for a DeviceAdd that a device signs. */

const OPTIONS = { force: true, localConfirmed: false, time: String };

describe("device reset in a full group, over the real relay", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const nearlyFull = useNearlyFull();
  const tempDir = useTempDirs();

  it("names the full group and the way out, and that way works", async () => {
    const relay = await relays();
    const { devices, phrase } = await realGroup(relay.url, tempDir, 1);
    const [a] = devices as [Replica];
    await remember(a, "written before the group filled");
    await serviceOver(a, { url: relay.url }).syncOnce();
    a.clock.setWallMs(Date.now() + 1_000);
    const url = await nearlyFull(relay.dataDir, 10);

    await expect(resetDevice(partsOver(a, { url }), OPTIONS)).rejects.toThrow(
      "The group's storage on the relay is full, so it cannot take this device's new identity. " +
        'Run "facta recovery restore" with your recovery phrase: the relay keeps room for that. ' +
        'Or free space from another device and run "facta device reset" again.',
    );

    a.clock.setWallMs(Date.now() + 2_000);
    await restore(a, phrase, { url }).catch((error: Error) => expect(error.message).toContain("in the group"));
    expect(a.crypto.pendingDeviceReset()).toBeNull();
    const ops = await a.store.ops.groupOps();
    const { trust } = reduceGroup(ops, a.crypto.group()!.recovery.signPublicKey);
    expect(trust.trusted).toContain(a.crypto.device().deviceId);
    // Nothing of the add is left to send: the relay took it, from the room it keeps.
    expect(await a.store.sync.outboxCount(a.crypto.group()!.recovery.signPublicKey)).toBe(0);
    expect(await textsOn(a)).toEqual(["written before the group filled"]);
  });
});
