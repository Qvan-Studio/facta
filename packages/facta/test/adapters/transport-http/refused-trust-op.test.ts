import { describe, expect, it } from "vitest";
import { resetDevice } from "../../../src/app/device-reset.ts";
import { TransportError } from "../../../src/core/ports/index.ts";
import type { Replica } from "../../app/sync/replica.ts";
import { useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { partsOver, realGroup, remember, remove, restore, serviceOver, textsOn } from "./real-group.ts";

/* Trust ops of this device that the relay refuses for good must not stop it syncing for ever. */

const OPTIONS = { force: true, localConfirmed: false, time: String };
const lost = () => Promise.reject(new TransportError("offline", "made up outage"));

describe("a trust op the relay will never take, over the real relay", { timeout: 60_000 }, () => {
  const relays = useRelays();
  const tempDir = useTempDirs();

  async function syncsAgain(on: Replica, peer: Replica, url: string) {
    await remember(on, "written after it came back");
    await serviceOver(on, { url }).syncOnce();
    await serviceOver(peer, { url }).syncOnce();
    await serviceOver(on, { url }).syncOnce();
    expect(await textsOn(peer)).toContain("written after it came back");
    expect(await on.store.sync.outboxCount(on.crypto.device().deviceId)).toBe(0);
    expect(on.crypto.currentEpochId()).toBe(peer.crypto.currentEpochId());
  }

  it("lets a device sync again after its reset lost the relay and another removed it", async () => {
    const { url } = await relays();
    const { devices, phrase } = await realGroup(url, tempDir, 2);
    const [a, b] = devices as [Replica, Replica];
    const oldId = a.deviceId;
    // Step 8 never arrives: the ops of the new id are committed and unsent.
    const cut = partsOver(a, {
      url,
      spy: (real) => ({ ...real, as: () => ({ ...real, pushHeaders: lost }), pushHeaders: real.pushHeaders }),
    });
    await expect(resetDevice(cut, OPTIONS)).rejects.toThrow("made up outage");
    b.clock.setWallMs(Date.now() + 1_000);
    await remove(b, oldId, { url });
    await expect(resetDevice(partsOver(a, { url }), OPTIONS)).rejects.toThrow("Another device removed this one");

    a.clock.setWallMs(Date.now() + 2_000);
    await restore(a, phrase, { url });

    await syncsAgain(a, b, url);
  });

  it("lets a restored device sync although it removed a device after its own removal", async () => {
    const { url } = await relays();
    const { devices, phrase } = await realGroup(url, tempDir, 3);
    const [a, b, c] = devices as [Replica, Replica, Replica];
    b.clock.setWallMs(Date.now() + 1_000);
    await remove(b, a.deviceId, { url });
    a.clock.setWallMs(Date.now() + 2_000);
    await remove(a, c.deviceId, null); // offline: A does not know yet
    a.clock.setWallMs(Date.now() + 3_000);

    await restore(a, phrase, { url });

    await syncsAgain(a, b, url);
  });

  it("recovers with plain syncs when the restore was cut off before its first pull", async () => {
    const { url } = await relays();
    const { devices, phrase } = await realGroup(url, tempDir, 3);
    const [a, b, c] = devices as [Replica, Replica, Replica];
    b.clock.setWallMs(Date.now() + 1_000);
    await remove(b, a.deviceId, { url });
    a.clock.setWallMs(Date.now() + 2_000);
    await remove(a, c.deviceId, null);
    a.clock.setWallMs(Date.now() + 3_000);
    // Step 8 goes out signed by the recovery key; the device's own first pull, step 10, does not arrive.
    await expect(restore(a, phrase, { url, spy: (real) => ({ ...real, pullHeaders: lost }) })).rejects.toThrow(
      "made up outage",
    );

    // Whatever the first cycle throws, the pull in it runs, and the next one goes through.
    await serviceOver(a, { url }).syncOnce().catch(() => undefined);

    await syncsAgain(a, b, url);
  });
});
