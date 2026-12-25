import { describe, expect, it } from "vitest";
import { removeDevices } from "../../src/app/device-remove.ts";
import { resetDevice } from "../../src/app/device-reset.ts";
import { restoreGroup, type RestoreDeps, type RestoreUi } from "../../src/app/recovery-restore.ts";
import { rotateRecovery } from "../../src/app/recovery-rotate.ts";
import { draftSyncIdentity } from "../../src/app/sync-identity.ts";
import { createSyncService } from "../../src/app/sync/index.ts";
import { syncDepsFor } from "../../src/app/sync-parts.ts";
import type { OpHeader } from "../../src/core/op/header.ts";
import type { Transport } from "../../src/core/ports/index.ts";
import { reduceGroup } from "../../src/core/reduce/reduce-group.ts";
import { memoryOf, partsOf } from "./command-parts.ts";
import { CTX, enroll, RELAY, SCOPE, START, startGroup, type Replica } from "./sync/replica.ts";
import { offline, useWorld, write } from "./sync/world.ts";

/* `facta recovery restore`: a device with only the phrase, and a re-run after any kill. */

const NOW = START + 1_000;

interface Ui extends RestoreUi {
  readonly lines: string[];
  readonly asked: string[][];
}

function ui({ discard = true, remove = true as boolean | null } = {}): Ui {
  const made: Ui = {
    lines: [],
    asked: [],
    confirmDiscard: async () => discard,
    confirmRemoval: async (devices) => (made.asked.push(devices.map((d) => d.name)), remove),
    write: (line) => void made.lines.push(line),
  };
  return made;
}

const textsOn = async (on: Replica) =>
  (await on.store.memories.heads({}, { limit: 50 })).items.map((m) => m.content?.text).sort();

const trustedOn = async (on: Replica) =>
  reduceGroup(await on.store.ops.groupOps(), on.crypto.group()!.recovery.signPublicKey).trust.trusted;

describe("facta recovery restore", () => {
  const world = useWorld();

  /** A with a phrase and a memory, and B; `phrase` is what A's owner wrote down. */
  async function group() {
    const [a, b] = [await world.replica(), await world.replica()];
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const draft = draftSyncIdentity({ crypto: a.crypto, store: a.store, clock: a.clock, device }, { deviceName: "laptop" });
    await draft.commit();
    await a.sync.registerGroup();
    await enroll(a, b);
    for (const on of [a, b]) await on.sync.syncOnce();
    a.clock.setWallMs(NOW);
    b.clock.setWallMs(NOW);
    await write(a, "from the first epoch");
    await a.sync.syncOnce();
    return { a, b, phrase: draft.phrase };
  }

  const removal = async (from: Replica, gone: Replica) => {
    const { store, crypto, clock, deviceId } = from;
    const deps = { store, crypto, clock, deviceId, syncGroupId: from.syncGroupId(), log: () => undefined, sync: from.sync };
    await removeDevices(deps, [gone.deviceId]);
  };

  async function fresh(): Promise<Replica> {
    const made = await world.replica();
    made.clock.setWallMs(NOW + 1_000);
    return made;
  }

  interface How {
    readonly extra?: Partial<RestoreDeps>;
    readonly group?: string | null;
    readonly screen?: Ui;
  }

  async function restore(on: Replica, phrase: string, how: How = {}) {
    const saved: string[] = [];
    const deps: RestoreDeps = { ...partsOf(on, world.relay()), saveRelay: async (url) => void saved.push(url), ...how.extra };
    const screen = how.screen ?? ui();
    const session = deps.crypto.recovery.open(phrase);
    try {
      const input = { session, group: how.group ?? null, deviceName: "new laptop" };
      const result = await restoreGroup(deps, screen, input);
      return { result, screen, saved };
    } finally {
      session.dispose();
    }
  }

  const headersOf = async (on: Replica): Promise<readonly OpHeader[]> => (await on.transport.pullHeaders({}, 1000)).headers;

  it("reads every memory with only the phrase, also from epochs made after a removal", async () => {
    const { a, b, phrase } = await group();
    await removal(a, b);
    await write(a, "from the second epoch");
    await a.sync.syncOnce();
    const c = await fresh();

    const done = await restore(c, phrase, { screen: ui({ remove: false }) });

    expect(done.result).toEqual({ deviceId: c.deviceId, unopenedKeys: 0 });
    expect(await textsOn(c)).toEqual(["from the first epoch", "from the second epoch"]);
    expect(done.saved).toEqual([RELAY]);
    expect(done.screen.asked).toEqual([["laptop"]]);
    expect(await trustedOn(c)).toEqual([a.deviceId, c.deviceId].sort());
    expect(c.crypto.currentEpochId()).toBe(a.crypto.currentEpochId());
  });

  it("removes the other devices on a yes, and the new device's epoch is closed to them", async () => {
    const { a, b, phrase } = await group();
    const c = await fresh();

    await restore(c, phrase);

    expect(await trustedOn(c)).toEqual([c.deviceId]);
    expect(await c.store.sync.outboxCount(c.deviceId)).toBe(0);
    for (const gone of [a, b]) expect(gone.crypto.epochIds()).not.toContain(c.crypto.currentEpochId());
  });

  it("names facta device remove when the question was not answered", async () => {
    const { a, b, phrase } = await group();
    const c = await fresh();

    const done = await restore(c, phrase, { screen: ui({ remove: null }) });

    expect(done.screen.lines).toContain('Nothing was removed. "facta device remove" removes a device.');
    expect(await trustedOn(c)).toEqual([a.deviceId, b.deviceId, c.deviceId].sort());
  });

  it("sends its DeviceAdd in a request of its own, authored and signed by the recovery key", async () => {
    const { a, phrase } = await group();
    const c = await fresh();
    const requests: (readonly OpHeader[])[] = [];
    const connect = (id: string): Transport => {
      const real = partsOf(c, world.relay()).connect(id);
      const spied: Transport = {
        ...real,
        pushHeaders: (headers) => (requests.push(headers), real.pushHeaders(headers)),
        as: () => spied,
      };
      return spied;
    };

    await restore(c, phrase, { extra: { connect }, screen: ui({ remove: false }) });

    const recovery = a.crypto.group()!.recovery.signPublicKey;
    const [first] = requests;
    expect(first?.map((h) => [h.trustType, h.deviceId, h.signerKey, h.subjectKey])).toEqual([
      ["device-add", recovery, recovery, c.deviceId],
    ]);
  });

  it("says that no group uses a phrase the relay does not know", async () => {
    await group();
    const c = await fresh();

    await expect(restore(c, c.crypto.recovery.generatePhrase())).rejects.toThrow(
      "No sync group on this relay uses this recovery phrase.",
    );
    expect(c.crypto.group()).toBeNull();
  });

  it("lists the groups when several use the phrase, and takes one of them", async () => {
    const { a, phrase } = await group();
    const c = await fresh();
    const connect = (id: string): Transport => {
      const real = partsOf(c, world.relay()).connect(id);
      return { ...real, lookupGroups: async () => [a.syncGroupId(), "B".repeat(22)] };
    };

    await expect(restore(c, phrase, { extra: { connect } })).rejects.toThrow(
      `Several sync groups on this relay use this recovery phrase:\n${a.syncGroupId()}\n${"B".repeat(22)}\n` +
        "Run it again with --group <id>.",
    );
    await expect(restore(c, phrase, { extra: { connect }, group: "C".repeat(22) })).rejects.toThrow(
      "That group is not among those this recovery phrase opens on this relay.",
    );
    expect(c.crypto.group()).toBeNull();

    await restore(c, phrase, { extra: { connect }, group: a.syncGroupId() });
    expect(c.syncGroupId()).toBe(a.syncGroupId());
  });

  it("refuses a group dated in the future before anything is changed", async () => {
    const { a, phrase } = await group();
    a.clock.setWallMs(NOW + 3_600_000);
    await a.commitDeviceAdd(await world.replica());
    await a.sync.syncOnce();
    const c = await fresh();

    await expect(restore(c, phrase)).rejects.toThrow(
      "The group's last device change is dated in the future. Check this device's clock.",
    );
    expect(c.crypto.group()).toBeNull();
  });

  it("refuses a device that is already in the group, and one of another group", async () => {
    const { a, phrase } = await group();
    const other = await fresh();
    await startGroup(other);
    await other.sync.registerGroup();

    await expect(restore(a, phrase)).rejects.toThrow('This device is already in the group. "facta device list" shows its devices.');
    await expect(restore(other, phrase)).rejects.toThrow("This device already belongs to a sync group.");
  });

  it("keeps an own unregistered group on no, and replaces it on yes", async () => {
    const { a, phrase } = await group();
    const c = await fresh();
    await write(c, "written before the restore");
    await startGroup(c);
    const own = c.syncGroupId();

    await expect(restore(c, phrase, { screen: ui({ discard: false }) })).rejects.toThrow("Nothing was changed.");
    expect(c.syncGroupId()).toBe(own);

    await restore(c, phrase, { screen: ui({ remove: false }) });

    expect(c.syncGroupId()).toBe(a.syncGroupId());
    await a.sync.syncOnce();
    expect(await textsOn(a)).toEqual(["from the first epoch", "written before the restore"]);
  });

  it("brings a removed device back", async () => {
    const { a, b, phrase } = await group();
    await removal(a, b);
    await write(a, "written while b was out");
    await a.sync.syncOnce();
    b.clock.setWallMs(NOW + 1_000);

    await restore(b, phrase, { screen: ui({ remove: false }) });

    expect(await textsOn(b)).toEqual(["from the first epoch", "written while b was out"]);
    await a.sync.syncOnce();
    expect(await trustedOn(a)).toEqual([a.deviceId, b.deviceId].sort());
  });

  it("repairs a reset that another device's removal left dead", async () => {
    const { a, b, phrase } = await group();
    const dies = { ...b.crypto, createEpoch: async (): Promise<string> => Promise.reject(new Error("killed")) };
    const options = { force: true, localConfirmed: false, time: String };
    await expect(resetDevice({ ...partsOf(b, world.relay()), crypto: dies }, options)).rejects.toThrow("killed");
    await removal(a, b);
    b.clock.setWallMs(NOW + 1_000);

    await restore(b, phrase, { screen: ui({ remove: false }) });

    expect(b.crypto.pendingDeviceReset()).toBeNull();
    expect(await trustedOn(b)).toEqual([a.deviceId, b.crypto.device().deviceId].sort());
  });

  const serviceOn = (on: Replica) =>
    createSyncService(syncDepsFor(partsOf(on, world.relay()), { deviceId: on.deviceId, syncGroupId: on.syncGroupId() }));

  /** A transport whose push of the recovery key's add never arrives. */
  const cutOff = (on: Replica): How => ({
    extra: {
      connect: (id: string): Transport => {
        const real = partsOf(on, world.relay()).connect(id);
        return { ...real, as: () => ({ ...real, pushHeaders: async () => Promise.reject(offline()) }) };
      },
    },
  });

  it("builds its add again once another device was restored with the same phrase", async () => {
    const { phrase } = await group();
    const [x, y] = [await fresh(), await fresh()];
    await expect(restore(x, phrase, cutOff(x))).rejects.toThrow("made up outage");
    y.clock.setWallMs(NOW + 2_000);
    await restore(y, phrase, { screen: ui({ remove: false }) });
    x.clock.setWallMs(NOW + 3_000);

    await restore(x, phrase, { screen: ui({ remove: false }) });

    expect(await trustedOn(x)).toEqual(expect.arrayContaining([x.deviceId, y.deviceId]));
    expect(await x.store.sync.outboxCount(x.crypto.group()!.recovery.signPublicKey)).toBe(0);
  });

  it.each(["facta sync", "facta recovery restore"])(
    "brings a removed device back with %s when its first pull was cut off before the rotation",
    async (next) => {
    const { a, b } = await group();
    await removal(a, b);
    const phrase = a.crypto.recovery.generatePhrase();
    const session = a.crypto.recovery.open(phrase);
    await rotateRecovery(partsOf(a, world.relay()), session);
    session.dispose();
    b.clock.setWallMs(NOW + 2_000);
    const rotation = (await headersOf(a)).find((h) => h.trustType === "recovery-rotate")!.opId;
    // The pull ends at the body of the RecoveryRotate: what is before it is committed.
    const connect = (id: string): Transport => {
      const real = partsOf(b, world.relay()).connect(id);
      return { ...real, getBody: async (opId, part) => (opId === rotation ? Promise.reject(offline()) : real.getBody(opId, part)) };
    };
    await expect(restore(b, phrase, { extra: { connect }, screen: ui({ remove: false }) })).rejects.toThrow(
      "made up outage",
    );
    expect(await trustedOn(b)).not.toContain(b.deviceId);

    if (next === "facta sync") await serviceOn(b).syncOnce();
    else await restore(b, phrase, { screen: ui({ remove: false }) });

    expect(await trustedOn(b)).toContain(b.deviceId);
    await serviceOn(a).syncOnce();
    expect(await trustedOn(a)).toContain(b.deviceId);
  },
  );

  const boom = async (): Promise<never> => Promise.reject(new Error("killed"));

  /** What the first run is given so that it dies right after one row of the step table. */
  const KILLS: Readonly<Record<string, (on: Replica) => How>> = {
    "1, the lookup": () => (world.relay().failNext("lookupGroups", offline()), {}),
    "2, the headers": () => (world.relay().failNext("pullHeaders", offline()), {}),
    "4, unwrapping": (on) => ({ extra: { crypto: { ...on.crypto, adoptGroup: boom } } }),
    "6, the group taken up": () => ({ extra: { saveRelay: boom } }),
    "7, the DeviceAdd committed": (on) => {
      const connect = (id: string): Transport => {
        const real = partsOf(on, world.relay()).connect(id);
        return { ...real, as: () => ({ ...real, pushHeaders: boom }) };
      };
      return { extra: { connect } };
    },
    "8, the relay took the add": (on) => {
      const connect = (id: string): Transport => {
        const real = partsOf(on, world.relay()).connect(id);
        const lost: Transport = { ...real, pushHeaders: async (headers) => (await real.pushHeaders(headers), boom()) };
        return { ...real, as: () => lost };
      };
      return { extra: { connect } };
    },
    "9, the pending reset": (on) => ({ extra: { crypto: { ...on.crypto, pendingDeviceReset: () => ({ finish: boom }) as never } } }),
    "10, the pull": (on) => {
      const finish = async (): Promise<void> => world.relay().failNext("pullHeaders", offline());
      return { extra: { crypto: { ...on.crypto, pendingDeviceReset: () => ({ finish }) as never } } };
    },
  };

  it.each(Object.keys(KILLS))("ends the same when killed after step %s and run again", async (row) => {
    const { a, b, phrase } = await group();
    const c = await fresh();
    await expect(restore(c, phrase, KILLS[row]!(c))).rejects.toThrow();

    const done = await restore(c, phrase).catch(async (error: unknown) => {
      // After step 8 is stored as sent there is nothing left to restore: the next cycle goes on.
      expect(String(error)).toContain("This device is already in the group.");
      await c.sync.syncOnce();
      return { saved: [RELAY] };
    });

    expect(await textsOn(c)).toEqual(["from the first epoch"]);
    expect(await trustedOn(c)).toContain(c.deviceId);
    const adds = (await headersOf(c)).filter((h) => h.trustType === "device-add" && h.subjectKey === c.deviceId);
    expect(adds).toHaveLength(1);
    expect(await c.store.sync.outboxCount(c.crypto.group()!.recovery.signPublicKey)).toBe(0);
    expect(done.saved).toEqual([RELAY]);
    expect([a.deviceId, b.deviceId]).not.toContain(c.deviceId);
  });
});
