import { describe, expect, it } from "vitest";
import { removeDevices } from "../../src/app/device-remove.ts";
import { resetDevice } from "../../src/app/device-reset.ts";
import { createSyncService } from "../../src/app/sync/index.ts";
import { partsOf } from "./command-parts.ts";
import { commitDeviceRemove } from "./lone-removal.ts";
import { enroll, START, type Replica } from "./sync/replica.ts";
import { useWorld } from "./sync/world.ts";

/* A key change dated ahead of this device: an epoch made now would not be the last one introduced,
 * so the next intake would go straight back to the old one. */

const HOUR = 3_600_000;
const NOW = START + 1_000;

const epochs = async (on: Replica): Promise<number> =>
  (await on.store.ops.groupOps()).filter((op) => op.structure.type === "key-epoch/v1").length;

const removal = (from: Replica, gone: Replica) => {
  const { store, crypto, clock, deviceId } = from;
  const deps = { store, crypto, clock, deviceId, syncGroupId: from.syncGroupId(), log: () => undefined, sync: null };
  return removeDevices(deps, [gone.deviceId]);
};

describe("a key epoch dated ahead of this device", () => {
  const world = useWorld();

  /** B took up an epoch of A dated an hour ahead; B's clock is right again. */
  async function ahead() {
    const [{ a, b }, c, d] = [await world.pair(), await world.replica(), await world.replica()];
    await enroll(a, c);
    await enroll(a, d);
    for (const on of [a, b, c, d]) await on.sync.syncOnce();
    a.clock.setWallMs(START + HOUR);
    await removal(a, d);
    await a.sync.push();
    b.clock.setWallMs(START + HOUR);
    // Intake only: B writes nothing while its clock reads ahead.
    await createSyncService({ ...b.deps(), joinPending: () => true }).pull();
    b.clock.reset(NOW); // as a process started once the clock was right again
    b.clock.setWallMs(NOW);
    return { a, b, c };
  }

  it("refuses a removal rather than leave the removed device with the current epoch", async () => {
    const { b, c } = await ahead();
    const before = { epochs: await epochs(b), held: b.crypto.epochIds().length };

    await expect(removal(b, c)).rejects.toThrow("dated ahead of this device's clock");

    expect({ epochs: await epochs(b), held: b.crypto.epochIds().length }).toEqual(before);
  });

  it("refuses a reset before the key is changed", async () => {
    const { b } = await ahead();
    const options = { force: true, localConfirmed: false, time: String };

    await expect(resetDevice(partsOf(b, world.relay()), options)).rejects.toThrow("dated ahead of this device's clock");

    expect(b.crypto.device().deviceId).toBe(b.deviceId);
    expect(b.crypto.pendingDeviceReset()).toBeNull();
  });

  it("skips the re-key instead of adding an epoch every cycle", async () => {
    const { b, c } = await ahead();
    // A lone removal of C by an older client, dated now: it leaves B's current epoch open to C.
    await commitDeviceRemove(b, c);
    const before = { epochs: await epochs(b), held: b.crypto.epochIds().length };

    for (let cycle = 0; cycle < 3; cycle++) await b.sync.syncOnce();

    expect({ epochs: await epochs(b), held: b.crypto.epochIds().length }).toEqual(before);
    expect(b.logs.filter((e) => e.event === "rekey-skipped").length).toBeGreaterThan(0);
  });

  /** N was paired while its clock and its host's read an hour ahead, then got its clock right. */
  async function addedAhead() {
    const [{ a, b }, c, n] = [await world.pair(), await world.replica(), await world.replica()];
    await enroll(a, c);
    for (const on of [a, b, c]) await on.sync.syncOnce();
    for (const on of [a, n]) on.clock.setWallMs(START + HOUR);
    await enroll(a, n);
    await n.sync.pull();
    n.clock.reset(NOW);
    n.clock.setWallMs(NOW);
    b.clock.setWallMs(NOW);
    await removal(b, c);
    await b.sync.push();
    return { b, c, n };
  }

  it("does not make an epoch every cycle on a device whose own DeviceAdd is dated ahead", async () => {
    const { n } = await addedAhead();
    await n.sync.pull();
    const before = { epochs: await epochs(n), held: n.crypto.epochIds().length };

    for (let cycle = 0; cycle < 8; cycle++) await n.sync.syncOnce();

    expect({ epochs: await epochs(n), held: n.crypto.epochIds().length }).toEqual(before);
  });

  it("refuses a removal on such a device before it makes a key", async () => {
    const { b, n } = await addedAhead();
    await n.sync.pull();
    const held = n.crypto.epochIds().length;

    await expect(removal(n, b)).rejects.toThrow("dated ahead of this device's clock");

    expect(n.crypto.epochIds()).toHaveLength(held);
  });
});
