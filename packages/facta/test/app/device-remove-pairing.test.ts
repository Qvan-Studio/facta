import { describe, expect, it } from "vitest";
import { listDevices } from "../../src/app/device-list.ts";
import { removeDevices } from "../../src/app/device-remove.ts";
import { runPairing, screen, usePairingWorld, type Side } from "./pairing-world.ts";

/* A device whose pairing failed after its DeviceAdd is in the list like any other. */

describe("removeDevices after a pairing that did not finish", { timeout: 60_000 }, () => {
  const world = usePairingWorld();

  /** J is added to A's group and never gets its keys: the grant does not arrive. */
  async function halfPaired() {
    const a = await world.host();
    const j = await world.side();
    const stop = new AbortController();
    const deps = a.deps();
    const push = async (): Promise<unknown> => {
      await deps.sync.push();
      stop.abort();
      throw new Error("made up failure");
    };
    await runPairing(a, j, { a: { sync: { ...deps.sync, push } }, j: { signal: stop.signal }, screenJ: screen() }).catch(
      () => undefined,
    );
    return { a, j };
  }

  const rowOf = async (a: Side, j: Side) =>
    (await listDevices({ store: a.replica.store, crypto: a.replica.crypto })).find(
      (row) => row.deviceId === j.replica.deviceId,
    );

  it("can remove it", async () => {
    const { a, j } = await halfPaired();
    expect(await rowOf(a, j)).toMatchObject({ status: "trusted" });
    const { replica } = a;

    await removeDevices(
      {
        store: replica.store,
        crypto: replica.crypto,
        clock: replica.clock,
        deviceId: replica.deviceId,
        syncGroupId: replica.syncGroupId(),
        log: () => undefined,
        sync: replica.restart(),
      },
      [j.replica.deviceId],
    );

    expect(await rowOf(a, j)).toMatchObject({ status: "removed" });
  });

  it("can pair it again when it is kept", async () => {
    const { a, j } = await halfPaired();

    const run = await runPairing(a, j);

    expect(run.j).toMatchObject({ status: "paired" });
    expect(await rowOf(a, j)).toMatchObject({ status: "trusted" });
  });
});
