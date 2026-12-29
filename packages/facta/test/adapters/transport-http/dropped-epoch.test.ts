import { describe, expect, it } from "vitest";
import { rotateRecovery } from "../../../src/app/recovery-rotate.ts";
import { TransportError, type Transport } from "../../../src/core/ports/index.ts";
import type { Replica } from "../../app/sync/replica.ts";
import { useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { useNearlyFull } from "./full-relay.ts";
import { partsOver, realGroup, remember, remove, restore, serviceOver, textsOn } from "./real-group.ts";

/* A KeyEpoch that never reaches the relay must take no memory with it. */

const down = () => Promise.reject(new TransportError("offline", "made up outage"));
const offline = (real: Transport): Transport => ({ ...real, pullHeaders: down, pushHeaders: down });

describe("memories written while a key epoch waits to be sent, over the real relay", { timeout: 120_000 }, () => {
  const relays = useRelays();
  const nearlyFull = useNearlyFull();
  const tempDir = useTempDirs();

  it("reach the others when the relay will never take that epoch", async () => {
    const { url } = await relays();
    const { devices, phrase, replica } = await realGroup(url, tempDir, 3);
    const [a, b, c] = devices as [Replica, Replica, Replica];
    b.clock.setWallMs(Date.now() + 1_000);
    await remove(b, a.deviceId, { url });
    a.clock.setWallMs(Date.now() + 2_000);
    await remember(a, "written before its removal");
    await remove(a, c.deviceId, { url, spy: offline }); // A does not know it was removed
    await remember(a, "written after its removal");
    a.clock.setWallMs(Date.now() + 3_000);
    await restore(a, phrase, { url });
    for (let cycle = 0; cycle < 3; cycle++) for (const on of [a, b]) await serviceOver(on, { url }).syncOnce();

    const fresh = await replica();
    fresh.clock.setWallMs(Date.now() + 5_000);
    await restore(fresh, phrase, { url });

    const both = ["written after its removal", "written before its removal"];
    expect(await textsOn(b)).toEqual(both);
    expect(await textsOn(fresh)).toEqual(both);
    expect(await b.store.sync.pending()).toEqual([]);
  });

  it("reach the others when a rotation has to wait behind them", async () => {
    const relay = await relays();
    const { devices } = await realGroup(relay.url, tempDir, 2);
    const [a, b] = devices as [Replica, Replica];
    const url = await nearlyFull(relay.dataDir, 90_000);
    // Written while the rotation runs, as an agent can, and at one wall time: there is no room to
    // stamp the rotation ahead of them.
    let written = false;
    const spy = (real: Transport): Transport => ({
      ...real,
      putBody: async (opId, part, bytes) => {
        if (!written) {
          written = true;
          for (let i = 0; i < 160; i++) await remember(a, `memory ${String(i).padStart(3, "0")}`);
        }
        return real.putBody(opId, part, bytes);
      },
    });
    const session = a.crypto.recovery.open(a.crypto.recovery.generatePhrase());
    const outcome = await rotateRecovery(partsOver(a, { url, spy }), session).catch((error: Error) => error);
    session.dispose();
    // Not taken back, and not sent past them: it goes out after them once there is room.
    expect(outcome).toEqual({ inForce: false, notSent: "older changes of this device are still waiting to be sent" });

    for (let cycle = 0; cycle < 3; cycle++) for (const on of [a, b]) await serviceOver(on, { url: relay.url }).syncOnce();

    expect((await b.store.memories.heads({}, { limit: 200 })).items).toHaveLength(160);
    expect((await b.store.ops.groupOps()).map((op) => op.structure.type)).toContain("recovery-rotate/v1");
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
    expect((await b.store.sync.pending()).map((entry) => entry.reason.kind)).toEqual([]);
  });
});
