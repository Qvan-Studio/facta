import { describe, expect, it } from "vitest";
import { removeDevices } from "../../src/app/device-remove.ts";
import { rotateRecovery } from "../../src/app/recovery-rotate.ts";
import { createSyncService } from "../../src/app/sync/index.ts";
import type { Transport } from "../../src/core/ports/index.ts";
import { partsOf } from "./command-parts.ts";
import { commitDeviceRemove } from "./lone-removal.ts";
import { enroll, START, type Replica } from "./sync/replica.ts";
import { useWorld } from "./sync/world.ts";

/* A DeviceRemove or RecoveryRotate whose header this device holds while its body is withheld: the
 * repair and the re-key must leave the key on its way out alone, and must not go round. */

const CYCLES = 12;

const epochIds = async (on: Replica): Promise<string[]> => [
  ...new Set(
    (await on.store.ops.groupOps()).flatMap((op) =>
      op.structure.type === "key-epoch/v1" ? [op.structure.epochId] : [],
    ),
  ),
];

const keyEpochs = async (on: Replica): Promise<string[]> =>
  (await on.store.ops.groupOps()).flatMap((op) => (op.structure.type === "key-epoch/v1" ? [op.opId] : []));

/** The epochs of `after` that are wrapped to `key`, by any stored KeyEpoch of any replica. */
async function wrappedTo(replicas: readonly Replica[], key: string, after: readonly string[]) {
  const found = new Set<string>();
  for (const on of replicas) {
    for (const { structure } of await on.store.ops.groupOps()) {
      if (structure.type !== "key-epoch/v1" || after.includes(structure.epochId)) continue;
      if (structure.wrappedKeys.some((wrap) => wrap.recipient === key)) found.add(structure.epochId);
    }
  }
  return [...found];
}

describe("a change this device holds the header of, with its body withheld", () => {
  const world = useWorld();

  async function group() {
    const { a, b } = await world.pair();
    const [c, d] = [await world.replica(), await world.replica()];
    await enroll(a, c);
    await enroll(a, d);
    for (const on of [a, b, c, d, a, b]) await on.sync.syncOnce();
    for (const on of [a, b, c, d]) on.clock.setWallMs(START + 1_000);
    return { a, b, c, d };
  }

  /** B's sync, never given the structure part of the ops of `type` that `from` has. */
  async function blindTo(b: Replica, from: Replica, type: string) {
    const ids = (await from.store.ops.groupOps()).filter((op) => op.structure.type === type).map((op) => op.opId);
    const real = b.transport;
    const transport: Transport = {
      ...real,
      getBody: (opId, part) => (ids.includes(opId) ? Promise.resolve({ kind: "missing" as const }) : real.getBody(opId, part)),
    };
    return createSyncService(b.deps(transport));
  }

  async function cycles(a: Replica, b: ReturnType<typeof createSyncService>, d: Replica) {
    for (let cycle = 0; cycle < CYCLES; cycle++) {
      for (const on of [a.sync, b, d.sync]) await on.syncOnce();
      for (const on of [a, d]) on.clock.advance(30_000);
    }
  }

  it("neither wraps a later epoch to the removed device nor makes a new one every cycle", async () => {
    const { a, b, c, d } = await group();
    const before = await epochIds(a);
    const { store, crypto, clock, deviceId } = a;
    const deps = { store, crypto, clock, deviceId, syncGroupId: a.syncGroupId(), log: () => undefined, sync: a.sync };
    await removeDevices(deps, [c.deviceId]);
    const service = await blindTo(b, a, "device-remove/v1");
    b.clock.advance(30_000);

    await cycles(a, service, d);
    const settled = (await epochIds(a)).length;
    await cycles(a, service, d);

    expect((await b.store.sync.pending()).map((e) => e.header.trustType)).toContain("device-remove");
    expect((await epochIds(a)).length).toBe(settled);
    expect(await wrappedTo([a, b, d], c.deviceId, before)).toEqual([]);
  });

  /* The ordinary case: what a removed device announced before its removal stays good. */
  it("makes no KeyEpoch for what the first device announced before its held removal", async () => {
    const { a, b, c } = await group();
    b.clock.setWallMs(START + 2_000);
    await commitDeviceRemove(b, a);
    await b.sync.push();
    const before = { ops: await keyEpochs(c), keys: c.crypto.epochIds() };
    const service = await blindTo(c, b, "device-remove/v1");

    await service.syncOnce();
    await service.syncOnce();

    expect((await c.store.sync.pending()).map((e) => e.header.trustType)).toEqual(["device-remove"]);
    expect({ ops: await keyEpochs(c), keys: c.crypto.epochIds() }).toEqual(before);

    c.clock.advance(3_600_000);
    for (let cycle = 0; cycle < 3; cycle++) for (const on of [b, c]) await on.sync.syncOnce();
    const settled = await keyEpochs(c);
    for (const on of [b, c]) await on.sync.syncOnce();

    expect(await c.store.sync.pending()).toEqual([]);
    expect(await keyEpochs(c)).toEqual(settled);
    expect(c.crypto.currentEpochId()).toBe(b.crypto.currentEpochId());
    expect(a.crypto.epochIds()).not.toContain(c.crypto.currentEpochId());
  });

  it("does not wrap a later epoch to the recovery key a held rotation replaces", async () => {
    const { a, b, d } = await group();
    const before = await epochIds(a);
    const old = a.crypto.group()!.recovery.signPublicKey;
    const session = a.crypto.recovery.open(a.crypto.recovery.generatePhrase());
    await rotateRecovery(partsOf(a, world.relay()), session);
    session.dispose();
    const service = await blindTo(b, a, "recovery-rotate/v1");
    b.clock.advance(30_000);

    await cycles(a, service, d);
    const settled = (await epochIds(a)).length;
    await cycles(a, service, d);

    expect((await b.store.sync.pending()).map((e) => e.header.trustType)).toContain("recovery-rotate");
    expect((await epochIds(a)).length).toBe(settled);
    expect(await wrappedTo([a, b, d], old, before)).toEqual([]);
  });
});
