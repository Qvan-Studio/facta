import { describe, expect, it } from "vitest";
import { applyOpsInTx } from "../../src/app/apply-ops.ts";
import { DeviceCommandError } from "../../src/app/device-errors.ts";
import type { KeyEpochEvent } from "../../src/app/key-epochs.ts";
import { keyEpochStructure, recoveryWraps, buildTrustOp } from "../../src/app/trust-ops.ts";
import type { Structure } from "../../src/core/op/types.ts";
import { enroll, START, type Replica } from "./sync/replica.ts";
import { useWorld } from "./sync/world.ts";

/* The KeyEpoch a removal and a re-key emit: who it is wrapped to. */

describe("keyEpochStructure", () => {
  const world = useWorld();

  async function three() {
    const { a, b } = await world.pair();
    const c = await world.replica();
    await enroll(a, c);
    a.clock.setWallMs(START + 1_000);
    return { a, b, c };
  }

  async function commit(on: Replica, structure: Structure): Promise<void> {
    const deps = { store: on.store, clock: on.clock, deviceId: on.deviceId, syncGroupId: on.syncGroupId() };
    const op = await buildTrustOp(deps, structure);
    await on.store.transact((tx) => applyOpsInTx(tx, [op]));
  }

  async function recipients(a: Replica, logs: KeyEpochEvent[] = []) {
    const epochId = await a.crypto.createEpoch();
    const ops = await a.store.ops.groupOps();
    const structure = keyEpochStructure({ crypto: a.crypto, log: (e) => void logs.push(e) }, ops, epochId);
    return structure.wrappedKeys.map((wrap) => wrap.recipient).sort();
  }

  const recovery = (on: Replica): string => on.crypto.group()!.recovery.signPublicKey;

  it("wraps to every trusted device and the recovery key, not to a removed one", async () => {
    const { a, b, c } = await three();
    await commit(a, { type: "device-remove/v1", key: c.deviceId });
    expect(await recipients(a)).toEqual([a.deviceId, b.deviceId, recovery(a)].sort());
  });

  it("leaves out a device whose KEM key is unusable, so one bad entry blocks no revocation", async () => {
    const { a, b, c } = await three();
    const bad = "B".repeat(43);
    await commit(a, { type: "device-add/v1", key: bad, kemPublicKey: "AAAA", name: "broken" });
    const logs: KeyEpochEvent[] = [];

    expect(await recipients(a, logs)).toEqual([a.deviceId, b.deviceId, c.deviceId, recovery(a)].sort());
    expect(logs).toEqual([{ event: "bad-device-key", deviceId: bad }]);
  });

  it("refuses a group with more devices than one epoch holds", async () => {
    const { a } = await three();
    const kemPublicKey = a.crypto.device().kemPublicKey;
    for (let i = 0; i < 61; i += 1) {
      await commit(a, { type: "device-add/v1", key: `${String(i).padStart(3, "0")}${"D".repeat(40)}`, kemPublicKey, name: "x" });
    }
    await expect(recipients(a)).rejects.toThrow(DeviceCommandError);
    await expect(recipients(a)).rejects.toThrow("more devices than one key epoch can hold (63)");
  });

  it("recoveryWraps wraps each held epoch without a wrap to that key, to that key alone", async () => {
    const { a } = await three();
    const current = a.crypto.currentEpochId() as string;
    const ops = await a.store.ops.groupOps();
    const given = a.crypto.group()!.recovery;
    expect(recoveryWraps(a.crypto, ops, given)).toEqual([]);

    const other = { signPublicKey: "S".repeat(43), kemPublicKey: a.crypto.device().kemPublicKey };
    const wraps = recoveryWraps(a.crypto, ops, other);
    expect(wraps.map((w) => [w.epochId, w.wrappedKeys.map((k) => k.recipient)])).toEqual([[current, [other.signPublicKey]]]);

    // An epoch this device does not hold is left to a device that does.
    const unheld = { ...a.crypto, epochIds: () => [] };
    expect(recoveryWraps(unheld, ops, other)).toEqual([]);
  });
});
