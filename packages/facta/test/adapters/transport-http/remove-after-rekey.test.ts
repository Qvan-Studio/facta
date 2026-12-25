import { describe, expect, it } from "vitest";
import { rotateRecovery } from "../../../src/app/recovery-rotate.ts";
import { restoreGroup, type RestoreUi } from "../../../src/app/recovery-restore.ts";
import { TransportError, type Transport } from "../../../src/core/ports/index.ts";
import type { Replica } from "../../app/sync/replica.ts";
import { useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { useNearlyFull } from "./full-relay.ts";
import { connectTo, partsOver, realGroup, remove, serviceOver } from "./real-group.ts";

/* An automatic re-key that a full group has no room for must not hold a removal back. */

const down = () => Promise.reject(new TransportError("offline", "made up outage"));
const unread = (real: Transport): Transport => ({ ...real, pullHeaders: down });

const removeAll: RestoreUi = { confirmDiscard: async () => true, confirmRemoval: async () => true, write: () => undefined };

describe("removing a device while a re-key waits in a full group, over the real relay", { timeout: 120_000 }, () => {
  const relays = useRelays();
  const nearlyFull = useNearlyFull();
  const tempDir = useTempDirs();

  const refused = async (on: Replica, url: string) =>
    expect(
      connectTo(url)({ deviceId: on.deviceId, syncGroupId: on.syncGroupId(), crypto: on.crypto }).pullHeaders({}, 10),
    ).rejects.toMatchObject({ kind: "unauthorized" });

  const cycles = async (replicas: readonly Replica[], url: string) => {
    for (let round = 0; round < 2; round++) {
      for (const on of replicas) await serviceOver(on, { url }).syncOnce().catch(() => undefined);
    }
  };

  it("after two devices removed two others at once", async () => {
    const relay = await relays();
    const { devices } = await realGroup(relay.url, tempDir, 5);
    const [a, b, c, d, e] = devices as [Replica, Replica, Replica, Replica, Replica];
    for (const on of devices) on.clock.setWallMs(Date.now() + 1_000);
    const url = await nearlyFull(relay.dataDir, 100);
    await remove(a, c.deviceId, { url });
    await remove(b, d.deviceId, { url, spy: unread });
    await cycles([a, b], url);

    a.clock.setWallMs(Date.now() + 2_000);
    await remove(a, e.deviceId, { url });
    await cycles([a, b], url);

    for (const gone of [c, d, e]) await refused(gone, url);
    // With room again the other device reads the removal, which was sealed again with an epoch it has.
    await cycles([a, b], relay.url);
    expect(await b.store.sync.pending()).toEqual([]);
  });

  it.each([3_000, 6_500])("after a rotation, with %i bytes of room", async (left) => {
    const relay = await relays();
    const { devices } = await realGroup(relay.url, tempDir, 3);
    const [a, b, c] = devices as [Replica, Replica, Replica];
    for (const on of devices) on.clock.setWallMs(Date.now() + 1_000);
    const url = await nearlyFull(relay.dataDir, left);
    const session = a.crypto.recovery.open(a.crypto.recovery.generatePhrase());
    await rotateRecovery(partsOver(a, { url }), session).catch(() => undefined);
    session.dispose();
    await cycles([a, b, c], url);

    b.clock.setWallMs(Date.now() + 2_000);
    await remove(b, c.deviceId, { url });
    await cycles([b], url);

    await refused(c, url);
  });

  it("when a restore removes the lost devices", async () => {
    const relay = await relays();
    const { devices, phrase, replica } = await realGroup(relay.url, tempDir, 3);
    const [a, b, c] = devices as [Replica, Replica, Replica];
    for (const on of devices) on.clock.setWallMs(Date.now() + 1_000);
    const url = await nearlyFull(relay.dataDir, 3_000);
    const next = a.crypto.recovery.generatePhrase();
    const session = a.crypto.recovery.open(next);
    const outcome = await rotateRecovery(partsOver(a, { url }), session).catch(() => null);
    const inForce = outcome !== null && outcome.inForce;
    session.dispose();
    await cycles([a, b, c], url);

    const fresh = await replica();
    fresh.clock.setWallMs(Date.now() + 5_000);
    const recovering = fresh.crypto.recovery.open(inForce ? next : phrase);
    const deps = { ...partsOver(fresh, { url }), saveRelay: async () => undefined };
    await restoreGroup(deps, removeAll, { session: recovering, group: null, deviceName: "new laptop" }).catch(() => undefined);
    recovering.dispose();

    for (const gone of [a, b, c]) await refused(gone, url);
  });
});
