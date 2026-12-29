import { describe, expect, it } from "vitest";
import { resetDevice } from "../../../src/app/device-reset.ts";
import { rotateRecovery } from "../../../src/app/recovery-rotate.ts";
import { commitDeviceAdd } from "../../../src/app/trust-ops.ts";
import { TransportError, type Transport } from "../../../src/core/ports/index.ts";
import { reduceGroup } from "../../../src/core/reduce/reduce-group.ts";
import type { Replica } from "../../app/sync/replica.ts";
import { useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { partsOver, realGroup, remember, remove, restore, serviceOver, textsOn } from "./real-group.ts";

/*
 * A removal made offline arrives late: the replay then ignores the KeyEpochs its subject made since,
 * and trusted devices may already have sealed with them.
 */

const MINUTES_10 = 600_000;

describe("a removal that arrives late, over the real relay", { timeout: 120_000 }, () => {
  const relays = useRelays(["--requests-per-minute", "1000000"]);
  const tempDir = useTempDirs();

  async function group(size = 4) {
    const { url } = await relays();
    const made = await realGroup(url, tempDir, size);
    const [a, b, c, d] = made.devices as [Replica, Replica, Replica, Replica];
    const all: Replica[] = [...made.devices];
    let now = Date.now() + 10_000;
    const tick = (ms = 60_000) => {
      now += ms;
      for (const on of all) on.clock.setWallMs(now);
    };
    tick();
    /** A has no network and removes C, which is still in use and removes D over the relay. */
    const split = async (removeD = true) => {
      await remove(a, c.deviceId, null);
      tick();
      if (removeD) await remove(c, d.deviceId, { url });
      tick();
      await serviceOver(b, { url }).syncOnce();
      tick();
    };
    const write = async (on: Replica, text: string) => {
      await remember(on, text);
      await serviceOver(on, { url }).syncOnce();
      tick();
    };
    const newDevice = async () => {
      const on = await made.replica();
      all.push(on);
      tick();
      return on;
    };
    return { url, a, b, c, d, devices: made.devices, split, write, tick, newDevice, phrase: made.phrase, now: () => now };
  }
  type Group = Awaited<ReturnType<typeof group>>;

  const kesOn = async (on: Replica) =>
    (await on.store.ops.groupOps()).filter((op) => op.structure.type === "key-epoch/v1").length;

  /** `cycles` rounds of syncs; the number of KeyEpochs each member had after each. */
  async function cycle(g: Group, members: readonly Replica[], cycles: number) {
    const counts: string[] = [];
    for (let i = 0; i < cycles; i++) {
      for (const on of members) await serviceOver(on, { url: g.url }).syncOnce();
      g.tick(MINUTES_10);
      counts.push((await Promise.all(members.map(kesOn))).join());
    }
    return counts;
  }

  const viewOf = async (on: Replica) => {
    const { trust } = reduceGroup(await on.store.ops.groupOps(), on.crypto.group()!.recovery.signPublicKey);
    return { trusted: [...trust.trusted].sort(), recovery: trust.recoveryKey, epoch: on.crypto.currentEpochId() };
  };

  /** `c` cannot open what was written after the repair. */
  async function opensNothing(g: Group, from: Replica, text: string): Promise<void> {
    const op = (await from.store.memories.heads({}, { limit: 50 })).items.find((m) => m.content?.text === text)!;
    await serviceOver(g.b, { url: g.url }).syncOnce();
    const real = partsOver(g.b, { url: g.url }).connect(g.b.syncGroupId());
    const body = await real.getBody(op.id, "structure");
    if (body.kind !== "ok") throw new Error(`no body: ${body.kind}`);
    expect(() => g.c.crypto.open({ opId: op.id, part: "structure", blob: body.bytes })).toThrow("no key for the epoch");
  }

  /** The members agree, stay quiet, hold nothing, and the recovery phrase reads what they wrote. */
  async function settled(g: Group, members: readonly Replica[], written: readonly string[]) {
    const counts = await cycle(g, members, 12);
    for (const on of members) await g.write(on, `after the repair ${members.indexOf(on)}`);
    counts.push(...(await cycle(g, members, 8)));

    const views = await Promise.all(members.map(viewOf));
    for (const view of views) expect(view).toEqual(views[0]);
    expect(views[0]!.trusted).not.toContain(g.c.deviceId);
    expect(new Set(counts.slice(-8)).size).toBe(1);
    const all = [...written, ...members.map((_, i) => `after the repair ${i}`)].sort();
    for (const on of members) {
      expect(await textsOn(on)).toEqual(all);
      expect(await on.store.sync.pending()).toEqual([]);
    }
    await opensNothing(g, members[0]!, "after the repair 0");
    const fresh = await g.newDevice();
    await restore(fresh, g.phrase, { url: g.url });
    expect(await textsOn(fresh)).toEqual(all);
  }

  /* A's removal of C reaches the relay without its bodies, and A never comes back. */
  it("lets the phrase open what was sealed with an epoch only the removed device announced", async () => {
    const g = await group(5);
    const { a, b, c, d, url } = g;
    const e = g.devices[4]!;
    await remove(a, c.deviceId, null);
    g.tick();
    await remove(c, e.deviceId, { url }); // C's epoch, which no other device announces
    g.tick();
    await serviceOver(b, { url }).syncOnce();
    g.tick();
    await g.write(b, "from B, sealed with C's epoch");
    const cut = (real: Transport): Transport => ({
      ...real,
      putBody: () => Promise.reject(new TransportError("offline", "made up: cut off")),
    });
    await expect(serviceOver(a, { url, spy: cut }).push()).rejects.toThrow("cut off");
    g.tick();

    const counts = await cycle(g, [b, d], 12);
    expect(new Set(counts.slice(-8)).size).toBe(1);
    const fresh = await g.newDevice();
    await restore(fresh, g.phrase, { url });

    expect(await textsOn(fresh)).toEqual(["from B, sealed with C's epoch"]);
  });

  it("leaves what a trusted device sealed with the ignored epoch readable everywhere", async () => {
    const g = await group();
    await g.split();
    await g.write(g.b, "from B, a trusted device");

    await settled(g, [g.a, g.b], ["from B, a trusted device"]);
  });

  it("never takes up the ignored epoch, which the removed device holds, when it wraps it again", async () => {
    const g = await group();
    await g.split();
    await g.write(g.b, "from B, a trusted device");
    expect(g.c.crypto.epochIds()).toContain(g.b.crypto.currentEpochId());

    await serviceOver(g.a, { url: g.url }).syncOnce(); // the removal arrives
    g.tick();
    await serviceOver(g.b, { url: g.url }).syncOnce();

    expect(g.c.crypto.epochIds()).not.toContain(g.b.crypto.currentEpochId());
  });

  it("makes no epoch after epoch in a group with room for one key epoch but not for the repair", async () => {
    const g = await group();
    await g.split();
    await g.write(g.b, "from B, a trusted device");
    await serviceOver(g.a, { url: g.url }).syncOnce(); // the removal arrives
    g.tick();
    const full = (real: Transport): Transport => ({
      ...real,
      pushHeaders: async (headers) => {
        if (headers.length > 1) throw new TransportError("over-quota", "made up: full");
        return real.pushHeaders(headers);
      },
    });

    const held: number[] = [];
    for (let i = 0; i < 5; i++) {
      await serviceOver(g.b, { url: g.url, spy: full }).syncOnce().catch(() => undefined);
      g.tick(MINUTES_10);
      held.push(g.b.crypto.epochIds().length);
    }

    expect(new Set(held).size).toBe(1);
  });

  it("keeps a device that was paired with the ignored epoch", async () => {
    const g = await group();
    await g.split();
    const j = await g.newDevice();
    const { b, url } = g;
    await commitDeviceAdd(
      { store: b.store, clock: b.clock, deviceId: b.deviceId, syncGroupId: b.syncGroupId() },
      { type: "device-add/v1", key: j.deviceId, kemPublicKey: j.crypto.device().kemPublicKey, name: "new" },
    );
    await serviceOver(b, { url }).push();
    for (const id of b.crypto.epochIds()) await j.crypto.unwrapKey(id, b.crypto.wrapKey(id, j.crypto.device().kemPublicKey));
    await j.crypto.adoptGroup(b.crypto.group()!, b.crypto.currentEpochId()!);
    await serviceOver(j, { url }).syncOnce();
    g.tick();

    await settled(g, [g.a, g.b, j], []);
    expect((await viewOf(g.a)).trusted).toContain(j.deviceId);
  });

  it("converges after the removed device rotated the phrase and another reset its id", async () => {
    const g = await group();
    const { a, b, c, d, url } = g;
    await remove(a, c.deviceId, null);
    g.tick();
    const session = c.crypto.recovery.open(c.crypto.recovery.generatePhrase());
    await rotateRecovery(partsOver(c, { url }), session);
    session.dispose();
    g.tick();
    await serviceOver(b, { url }).syncOnce();
    g.tick();
    await resetDevice(partsOver(b, { url }), { force: true, localConfirmed: false, time: String });
    g.tick();

    await settled(g, [a, b, d], []);
  });
});
