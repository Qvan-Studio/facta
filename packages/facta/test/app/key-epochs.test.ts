import { describe, expect, it } from "vitest";
import { buildOp } from "../../src/app/build-op.ts";
import { commitOps } from "../../src/app/commit.ts";
import { absorbKeyEpochs, type KeyEpochEvent } from "../../src/app/key-epochs.ts";
import { rotate, START } from "./pairing-world.ts";
import { held, useWorld, write } from "./sync/world.ts";
import type { Replica } from "./sync/replica.ts";

const textOf = async (on: Replica, id: string) => (await on.store.memories.get(id))?.content?.text;

describe("key-epoch intake", () => {
  const world = useWorld();

  it("unwraps a new epoch on pull, makes it current and releases what was held for it", async () => {
    const { a, b } = await world.pair();
    a.clock.setWallMs(START + 1_000);
    const epochId = await rotate(a, [a, b]);
    const id = await write(a, "Sealed under the new epoch");
    await a.sync.push();

    const pulled = await b.sync.pull();

    expect(b.crypto.currentEpochId()).toBe(epochId);
    expect(pulled.released).toBeGreaterThanOrEqual(1);
    expect(await textOf(b, id)).toBe("Sealed under the new epoch");
    expect(await held(b)).toEqual([]);
  });

  it("leaves a device without a wrap on the old epoch, holding what it cannot read", async () => {
    const { a, b } = await world.pair();
    const before = b.crypto.currentEpochId();
    a.clock.setWallMs(START + 1_000);
    await rotate(a, [a]);
    const id = await write(a, "Not for B");
    await a.sync.push();

    await b.sync.pull();

    expect(b.crypto.currentEpochId()).toBe(before);
    expect(await held(b)).toEqual([[id, "unknown-epoch"]]);
  });

  it("leaves a current epoch that only trusted devices hold alone, and re-keys once one is removed", async () => {
    const { a, b } = await world.pair();
    const before = a.crypto.currentEpochId();
    await a.sync.syncOnce();
    expect(a.crypto.currentEpochId()).toBe(before);

    a.clock.setWallMs(START + 1_000);
    const deps = { clock: a.clock, device: { deviceId: a.deviceId, syncGroupId: a.syncGroupId() } };
    await commitOps(a.store, [buildOp(deps, { type: "device-remove/v1", key: b.deviceId }, null)]);
    await a.sync.syncOnce();

    expect(a.crypto.currentEpochId()).not.toBe(before);
  });

  it("logs a wrap that does not open and carries on", async () => {
    const { a, b } = await world.pair();
    const epochId = "0194f7c2-0000-7000-8000-0000000000e9";
    const appDeps = { clock: b.clock, device: { deviceId: a.deviceId, syncGroupId: a.syncGroupId() } };
    const wrappedKeys = [{ recipient: b.deviceId, wrapped: "AAAA" }];
    await commitOps(b.store, [buildOp(appDeps, { type: "key-epoch/v1", epochId, wrappedKeys }, null)]);
    const logs: KeyEpochEvent[] = [];

    const result = await absorbKeyEpochs({ store: b.store, crypto: b.crypto, localDeviceId: b.deviceId, log: (e) => void logs.push(e) });

    expect(result).toEqual({ unwrapped: 0 });
    expect(logs).toEqual([{ event: "bad-epoch-key", opId: expect.any(String), why: "malformed" }]);
    expect(b.crypto.epochIds()).not.toContain(epochId);
  });

  it("does not fall back to an older epoch while the current one's op has not arrived", async () => {
    const { a, b } = await world.pair();
    const early = await a.crypto.createEpoch(); // held by B, introduced by no stored op
    await b.crypto.unwrapKey(early, a.crypto.wrapKey(early, b.crypto.device().kemPublicKey));
    await b.crypto.setCurrentEpoch(early);

    await absorbKeyEpochs({ store: b.store, crypto: b.crypto, localDeviceId: b.deviceId, log: () => undefined });

    expect(b.crypto.currentEpochId()).toBe(early);
  });
});
