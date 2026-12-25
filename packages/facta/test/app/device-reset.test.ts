import { describe, expect, it } from "vitest";
import { removeDevices } from "../../src/app/device-remove.ts";
import { planReset, resetDevice, type ResetOptions } from "../../src/app/device-reset.ts";
import { syncDepsFor, type SyncParts } from "../../src/app/sync-parts.ts";
import { draftSyncIdentity } from "../../src/app/sync-identity.ts";
import { createSyncService } from "../../src/app/sync/index.ts";
import { localSeed } from "../../src/core/hlc.ts";
import { TransportError, type Crypto, type DeviceResetSession, type Transport } from "../../src/core/ports/index.ts";
import { reduceGroup } from "../../src/core/reduce/reduce-group.ts";
import { FakeClock } from "../support/fake-clock.ts";
import { memoryOf, partsOf } from "./command-parts.ts";
import { CTX, SCOPE, START, startGroup, type Replica } from "./sync/replica.ts";
import { offline, useWorld, write } from "./sync/world.ts";

/* `facta device reset`: a new device id for one whose clock ran ahead, and a re-run after any kill. */

const HOUR = 3_600_000;
const NOW = START + 1_000;
const OPTIONS: ResetOptions = { force: false, localConfirmed: false, time: (ms) => `at ${ms}` };

const remember = async (on: Replica, text: string) =>
  (await memoryOf(on).remember(CTX, { text, scope: SCOPE, source: "manual" })).id;

const textsOn = async (on: Replica) =>
  (await on.store.memories.heads({}, { limit: 50 })).items.map((m) => m.content?.text).sort();

const trustOn = async (on: Replica) =>
  reduceGroup(await on.store.ops.groupOps(), on.crypto.group()!.recovery.signPublicKey).trust;

/** A crypto whose sessions are changed by `change`. */
const sessions = (crypto: Crypto, change: (real: DeviceResetSession) => Partial<DeviceResetSession>): Crypto => ({
  ...crypto,
  beginDeviceReset: () => {
    const real = crypto.beginDeviceReset();
    return { ...real, ...change(real) };
  },
});

const boom = (): never => {
  throw new Error("killed");
};

/** Runs `real` once and then fails, as a process killed right after it. */
const killedAfter = <A extends unknown[], R>(real: (...args: A) => Promise<R>) => {
  return async (...args: A): Promise<R> => {
    await real(...args);
    return boom();
  };
};

describe("facta device reset", () => {
  const world = useWorld();

  /** A and B in a group; A's clock ran an hour ahead, wrote a memory, and is right again. */
  async function drifted() {
    const { a, b } = await world.pair();
    await write(a, "before the jump");
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    a.clock.setWallMs(START + HOUR);
    await write(a, "written ahead");
    a.clock.setWallMs(NOW);
    b.clock.setWallMs(NOW);
    return { a, b, oldId: a.deviceId };
  }

  const parts = (a: Replica, extra: Partial<SyncParts> = {}) => partsOf(a, world.relay(), extra);

  async function onRelay(b: Replica) {
    const { headers } = await b.transport.pullHeaders({}, 1000);
    return headers;
  }

  async function removeNeverWithoutAdd(b: Replica, oldId: string, newId: string): Promise<void> {
    const headers = await onRelay(b);
    const removed = headers.some((h) => h.trustType === "device-remove" && h.subjectKey === oldId);
    const added = headers.some((h) => h.trustType === "device-add" && h.subjectKey === newId);
    expect(removed && !added).toBe(false);
  }

  async function expectReset(a: Replica, b: Replica, oldId: string): Promise<void> {
    const newId = a.crypto.device().deviceId;
    expect(newId).not.toBe(oldId);
    expect(a.crypto.pendingDeviceReset()).toBeNull();
    expect(await a.store.sync.outboxCount(newId)).toBe(0);
    const headers = await onRelay(b);
    const count = (type: string, subject: string) =>
      headers.filter((h) => h.trustType === type && h.subjectKey === subject).length;
    expect([count("device-add", newId), count("device-remove", oldId)]).toEqual([1, 1]);
    await b.sync.syncOnce();
    expect((await trustOn(b)).trusted).toEqual([b.deviceId, newId].sort());
    expect(b.crypto.currentEpochId()).toBe(a.crypto.currentEpochId());
  }

  it("gives the device a new id that writes, and the peer trusts it instead of the old one", async () => {
    const { a, b, oldId } = await drifted();
    await expect(write(a, "blocked")).rejects.toThrow("Writes are blocked");

    const result = await resetDevice(parts(a), OPTIONS);

    expect(result).toEqual({ kind: "done", deviceId: a.crypto.device().deviceId });
    await remember(a, "after the reset");
    await daemonCycle(a);
    await expectReset(a, b, oldId);
    expect(await textsOn(b)).toEqual(["after the reset", "before the jump"]);
  });

  /** A push under the new id, as the daemon makes it after its restart. */
  async function daemonCycle(a: Replica): Promise<void> {
    const how = { deviceId: a.crypto.device().deviceId, syncGroupId: a.syncGroupId() };
    await createSyncService(syncDepsFor(parts(a), how)).syncOnce();
  }

  it("writes after a restart too: the old id's ops no longer set the clock", async () => {
    const { a } = await drifted();
    await resetDevice(parts(a), OPTIONS);

    const frontier = await a.store.ops.frontier();
    const restarted = new FakeClock(NOW + 1_000, 5);
    restarted.observe(localSeed(frontier, a.crypto.device().deviceId, restarted.wallMs()));

    expect(() => restarted.now()).not.toThrow();
  });

  it("is refused while the clock is fine, unless forced", async () => {
    const { a, b } = await world.pair();
    a.clock.setWallMs(NOW);
    b.clock.setWallMs(NOW);

    await expect(resetDevice(parts(a), OPTIONS)).rejects.toThrow(
      "The clock is fine, so there is nothing to reset. Use --force to get a new device identity anyway.",
    );
    expect(a.crypto.device().deviceId).toBe(a.deviceId);

    expect(await resetDevice(parts(a), { ...OPTIONS, force: true })).toMatchObject({ kind: "done" });
    await expectReset(a, b, a.deviceId);
  });

  it("changes nothing while the relay is down", async () => {
    const { a, oldId } = await drifted();
    world.relay().failNext("pullHeaders", offline());

    await expect(resetDevice(parts(a), OPTIONS)).rejects.toThrow("Nothing was changed. made up outage");

    expect(a.crypto.device().deviceId).toBe(oldId);
    expect(a.crypto.pendingDeviceReset()).toBeNull();
  });

  it("changes nothing while ops of the old id cannot be sent", async () => {
    const { a, oldId } = await drifted();
    world.relay().failNext("pushHeaders", offline());

    await expect(resetDevice(parts(a), OPTIONS)).rejects.toThrow(
      "Some of this device's changes could not be sent, so nothing was changed: made up outage",
    );

    expect(a.crypto.device().deviceId).toBe(oldId);
  });

  it("is refused for a device whose own add is dated ahead, and says until when", async () => {
    const { a, b } = await world.pair();
    a.clock.setWallMs(START + HOUR);
    await a.commitDeviceAdd(b);
    await a.sync.syncOnce();
    b.clock.setWallMs(START + HOUR);
    await b.sync.syncOnce();
    b.clock.setWallMs(NOW);

    await expect(resetDevice(parts(b), { ...OPTIONS, force: true })).rejects.toThrow(
      `This device was added to the group with a clock that was ahead, so it cannot be reset before at ${START + HOUR}. ` +
        "Nothing was changed.",
    );

    expect(b.crypto.device().deviceId).toBe(b.deviceId);
  });

  it("is refused while the device's own group is not on the relay", async () => {
    const a = await world.replica();
    await startGroup(a);

    await expect(resetDevice(parts(a), { ...OPTIONS, force: true })).rejects.toThrow(
      'Run "facta sync" first: this device\'s sync group is not on the relay yet.',
    );
  });

  it("gives a device in no group a new id, only once confirmed", async () => {
    const a = await world.replica();
    const forced = { ...OPTIONS, force: true };
    expect(await planReset(parts(a), forced)).toBe("local-only");
    await expect(resetDevice(parts(a), forced)).rejects.toThrow("Nothing was changed.");

    const result = await resetDevice(parts(a), { ...forced, localConfirmed: true });

    expect(result).toEqual({ kind: "local-only", deviceId: a.crypto.device().deviceId });
    expect(result.deviceId).not.toBe(a.deviceId);
    expect(a.crypto.pendingDeviceReset()).toBeNull();
  });

  it.each(["a device still in no group", "one that has started a group since"])(
    "finishes a local reset that was cut off, on %s",
    async (which) => {
      const a = await world.replica();
      const forced = { ...OPTIONS, force: true, localConfirmed: true };
      const crypto = sessions(a.crypto, () => ({ finish: async () => boom() }));
      await expect(resetDevice(parts(a, { crypto }), forced)).rejects.toThrow("killed");
      const id = a.crypto.device().deviceId;
      if (which === "one that has started a group since") {
        const device = { deviceId: id, syncGroupId: a.syncGroupId() };
        await draftSyncIdentity({ crypto: a.crypto, store: a.store, clock: a.clock, device }, { deviceName: "n" }).commit();
      }

      const result = await resetDevice(parts(a), { ...forced, localConfirmed: false });

      expect(result).toEqual({ kind: "local-only", deviceId: id });
      expect(a.crypto.pendingDeviceReset()).toBeNull();
    },
  );

  const once = <A extends unknown[], R>(fail: (...args: A) => R, real: (...args: A) => R) => {
    let used = false;
    return (...args: A): R => {
      if (used) return real(...args);
      used = true;
      return fail(...args);
    };
  };

  /** What the first run is given so that it dies right after one row of the step table. */
  const KILLS: Readonly<Record<string, (a: Replica) => Partial<SyncParts>>> = {
    "1, the pull": () => {
      world.relay().failNext("pullHeaders", offline());
      return {};
    },
    "2, the push": () => {
      world.relay().failNext("pushHeaders", offline());
      return {};
    },
    "3, staging the key": (a) => ({ crypto: sessions(a.crypto, () => ({ signHeaderAsOld: boom, commit: async () => boom() })) }),
    "4, the key file write": (a) => ({ crypto: sessions(a.crypto, (real) => ({ commit: killedAfter(() => real.commit()) })) }),
    "5, the clock": (a) => ({ clock: Object.assign(Object.create(a.clock) as FakeClock, { reset: boom }) }),
    "6, the new epoch": (a) => ({ crypto: { ...a.crypto, createEpoch: async () => boom() } }),
    "6, the transaction": (a) => ({ crypto: { ...a.crypto, setCurrentEpoch: async () => boom() } }),
    "8, the relay took the add": (a) => ({
      connect: (group: string) => {
        const real = parts(a).connect(group);
        return { ...real, as: () => ({ ...real, pushHeaders: killedAfter(real.pushHeaders) }) } satisfies Transport;
      },
    }),
    "9, the old seed": (a) => ({ crypto: sessions(a.crypto, () => ({ finish: async () => boom() })) }),
    "10, the sync": (a) => ({
      crypto: sessions(a.crypto, (real) => ({
        finish: async () => {
          await real.finish();
          world.relay().failNext("pushHeaders", offline());
        },
      })),
    }),
  };

  it.each(Object.keys(KILLS))("ends the same when killed after step %s and run again", async (row) => {
    const { a, b, oldId } = await drifted();
    await expect(resetDevice(parts(a, KILLS[row]!(a)), OPTIONS)).rejects.toThrow();
    await removeNeverWithoutAdd(b, oldId, a.crypto.device().deviceId);

    // After step 9 nothing is pending: the next cycle sends what is left.
    if (a.crypto.pendingDeviceReset() === null && a.crypto.device().deviceId !== oldId) await daemonCycle(a);
    else await resetDevice(parts(a), OPTIONS);

    await expectReset(a, b, oldId);
  });

  it("says that another device removed this one meanwhile, and keeps the old key", async () => {
    const { a, b, oldId } = await drifted();
    const dies = sessions(a.crypto, (real) => ({ commit: killedAfter(() => real.commit()) }));
    await expect(resetDevice(parts(a, { crypto: dies }), OPTIONS)).rejects.toThrow("killed");
    await removeAsB(b, oldId);
    // The memory relay checks no signer: the real one refuses the old key and the new one alike.
    const refusing = (group: string): Transport => {
      const real = parts(a).connect(group);
      const gone = { ...real, pushHeaders: async () => Promise.reject(new TransportError("unauthorized", "made up", 401)) };
      return { ...gone, as: () => gone };
    };

    await expect(resetDevice(parts(a, { connect: refusing }), OPTIONS)).rejects.toThrow(
      'Another device removed this one meanwhile. Run "facta recovery restore" to add it again.',
    );

    expect(a.crypto.pendingDeviceReset()).not.toBeNull();
  });

  it("finishes when the old id was removed after the relay had taken the add", async () => {
    const { a, b, oldId } = await drifted();
    const lost = KILLS["8, the relay took the add"]!(a);
    await expect(resetDevice(parts(a, lost), OPTIONS)).rejects.toThrow();
    await removeAsB(b, oldId);
    const relay = world.relay();
    const refusing = (group: string): Transport => {
      const real = parts(a).connect(group);
      const gone = async () => Promise.reject(new TransportError("unauthorized", "made up", 401));
      return { ...real, as: () => ({ ...relay.transportFor({ deviceId: oldId, syncGroupId: group }), pushHeaders: gone }) };
    };

    await expect(resetDevice(parts(a, { connect: refusing }), OPTIONS)).resolves.toMatchObject({ kind: "done" });
    expect(a.crypto.pendingDeviceReset()).toBeNull();
  });

  async function removeAsB(b: Replica, deviceId: string): Promise<void> {
    await b.sync.syncOnce();
    const deps = {
      store: b.store,
      crypto: b.crypto,
      clock: b.clock,
      deviceId: b.deviceId,
      syncGroupId: b.syncGroupId(),
      log: () => undefined,
      sync: b.sync,
    };
    await removeDevices(deps, [deviceId]);
  }
});
