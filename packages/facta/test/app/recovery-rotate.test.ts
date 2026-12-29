import { describe, expect, it } from "vitest";
import { rotateRecovery } from "../../src/app/recovery-rotate.ts";
import { restoreGroup, type RestoreUi } from "../../src/app/recovery-restore.ts";
import { draftSyncIdentity } from "../../src/app/sync-identity.ts";
import type { OpHeader } from "../../src/core/op/header.ts";
import { TransportError, type Transport } from "../../src/core/ports/index.ts";
import { memoryOf, partsOf } from "./command-parts.ts";
import { CTX, enroll, SCOPE, START, type Replica } from "./sync/replica.ts";
import { offline, useWorld, write } from "./sync/world.ts";

/* `facta recovery rotate`: a new phrase that restores, and an old one that no longer does. */

const NOW = START + 1_000;
const NOT_ROTATED =
  "This rotation did not happen: the phrase just shown does not count. Keep every phrase you had before.";
const NO_GROUP = "No sync group on this relay uses this recovery phrase.";

const keep: RestoreUi = { confirmDiscard: async () => true, confirmRemoval: async () => false, write: () => undefined };

const textsOn = async (on: Replica) =>
  (await on.store.memories.heads({}, { limit: 50 })).items.map((m) => m.content?.text).sort();

describe("facta recovery rotate", () => {
  const world = useWorld();

  /** A with a phrase and a memory, and B. */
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
    await write(a, "before the rotation");
    await a.sync.syncOnce();
    return { a, b, old: draft.phrase };
  }

  /** Rotates on `on`; the new phrase and what was not sent. */
  async function rotate(on: Replica, extra: Parameters<typeof partsOf>[2] = {}) {
    const phrase = on.crypto.recovery.generatePhrase();
    const session = on.crypto.recovery.open(phrase);
    try {
      return { phrase, ...(await rotateRecovery(partsOf(on, world.relay(), extra), session)) };
    } finally {
      session.dispose();
    }
  }

  async function restore(phrase: string): Promise<Replica> {
    const on = await world.replica();
    on.clock.setWallMs(NOW + 2_000);
    const session = on.crypto.recovery.open(phrase);
    try {
      const deps = { ...partsOf(on, world.relay()), saveRelay: async () => undefined };
      await restoreGroup(deps, keep, { session, group: null, deviceName: "new laptop" });
      return on;
    } finally {
      session.dispose();
    }
  }

  async function syncAll(...replicas: readonly Replica[]) {
    for (const on of replicas) {
      await on.sync.syncOnce();
      expect(await on.store.sync.rejected(5)).toEqual([]);
    }
  }

  it("makes the new phrase restore, and the old one open nothing", async () => {
    const { a, b, old } = await group();

    const done = await rotate(a);

    expect(done.notSent).toBeNull();
    await write(a, "after the rotation");
    await syncAll(a, b);
    expect(await textsOn(b)).toEqual(["after the rotation", "before the rotation"]);
    await expect(restore(old)).rejects.toThrow(NO_GROUP);
    const c = await restore(done.phrase);
    expect(await textsOn(c)).toEqual(["after the rotation", "before the rotation"]);
    await syncAll(a, b);
  });

  it("wraps the older epochs to the new phrase itself, with no other device to do it", async () => {
    const { a } = await group();

    const { phrase } = await rotate(a);

    expect(await textsOn(await restore(phrase))).toEqual(["before the rotation"]);
  });

  it("restores after two rotations, and keeps the genesis key the group's root", async () => {
    const { a, b } = await group();
    const genesis = a.crypto.group()!.recovery.signPublicKey;

    const first = await rotate(a);
    a.clock.advance(1_000);
    const second = await rotate(a);
    await write(a, "after two rotations");
    await syncAll(a, b);

    await expect(restore(first.phrase)).rejects.toThrow(NO_GROUP);
    const c = await restore(second.phrase);
    expect(await textsOn(c)).toEqual(["after two rotations", "before the rotation"]);
    for (const on of [a, b, c]) expect(on.crypto.group()!.recovery.signPublicKey).toBe(genesis);
  });

  it("puts the rotation ahead of ops that are waiting", async () => {
    const { a, b } = await group();
    a.clock.advance(1_000);
    await write(a, "waiting");

    expect((await rotate(a)).notSent).toBeNull();

    await syncAll(a, b);
    expect(await textsOn(b)).toContain("waiting");
  });

  it("seals the rotation and the proof with the epoch the peers already have", async () => {
    const { a, b } = await group();
    const before = a.crypto.currentEpochId();

    await rotate(a);

    const { headers } = await b.transport.pullHeaders({}, 1000);
    const trust = headers.filter((h) => h.trustType === "recovery-rotate" || h.trustType === "device-remove");
    expect(trust).toHaveLength(2);
    for (const header of trust) {
      const body = await b.transport.getBody(header.opId, "structure");
      if (body.kind !== "ok") throw new Error(`no body: ${body.kind}`);
      // B holds no epoch made by the rotation yet.
      expect(b.crypto.open({ opId: header.opId, part: "structure", blob: body.bytes }).byteLength).toBeGreaterThan(0);
    }
    expect(a.crypto.currentEpochId()).not.toBe(before);
  });

  it("changes nothing while offline", async () => {
    const { a } = await group();
    const before = [(await a.store.ops.groupOps()).length, a.crypto.currentEpochId()];
    world.relay().failNext("pullHeaders", offline());

    await expect(rotate(a)).rejects.toThrow(NOT_ROTATED);

    expect([(await a.store.ops.groupOps()).length, a.crypto.currentEpochId()]).toEqual(before);
  });

  it("rotates nothing when the log cannot be read again after the wraps", async () => {
    const { a, old } = await group();
    // The first body goes up with the wraps: from then on the relay cannot be read.
    const connect = (id: string): Transport => {
      const real = partsOf(a, world.relay()).connect(id);
      return { ...real, putBody: (...sent) => (world.relay().failNext("pullHeaders", offline()), real.putBody(...sent)) };
    };

    await expect(rotate(a, { connect })).rejects.toThrow(
      `${NOT_ROTATED} The keys for the new phrase were sent, but the relay could not be read again.`,
    );

    const rotations = (await a.store.ops.groupOps()).filter((op) => op.structure.type === "recovery-rotate/v1");
    expect(rotations).toEqual([]);
    expect(await textsOn(await restore(old))).toEqual(["before the rotation"]);
  });

  it("takes back the whole rotation, and its epoch, when the relay has no room for it", async () => {
    const { a, b, old } = await group();
    const epoch = a.crypto.currentEpochId();
    const connect = (id: string): Transport => {
      const real = partsOf(a, world.relay()).connect(id);
      const full = new TransportError("over-quota", "made up: full");
      return {
        ...real,
        pushHeaders: async (headers) =>
          headers.some((h) => h.trustType === "recovery-rotate") ? Promise.reject(full) : real.pushHeaders(headers),
      };
    };

    await expect(rotate(a, { connect })).rejects.toThrow(NOT_ROTATED);

    expect(a.crypto.currentEpochId()).toBe(epoch);
    const types = (await a.store.ops.groupOps()).map((op) => op.structure.type);
    expect(types).not.toContain("recovery-rotate/v1");
    expect(types).not.toContain("device-remove/v1");
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
    await write(a, "after the rotation was taken back");
    await syncAll(a, b);
    expect(await textsOn(b)).toContain("after the rotation was taken back");
    expect(await textsOn(await restore(old))).toContain("after the rotation was taken back");
  });

  const boom = async (): Promise<never> => Promise.reject(new Error("killed"));

  it("changes nothing when killed in step 1, at the first wrap to the new key", async () => {
    const { a, old } = await group();
    const crypto = {
      ...a.crypto,
      wrapKey: (): never => {
        throw new Error("killed");
      },
    };

    await expect(rotate(a, { crypto })).rejects.toThrow("killed");

    await syncAll(a);
    expect(await textsOn(await restore(old))).toEqual(["before the rotation"]);
  });

  it("leaves only an unused key when killed in step 2, at the new epoch", async () => {
    const { a, old } = await group();
    // The wraps of step 1 work. The first wrap after a new epoch exists is `keyEpochStructure`'s.
    let inStep2 = false;
    const crypto = {
      ...a.crypto,
      createEpoch: () => ((inStep2 = true), a.crypto.createEpoch()),
      wrapKey: (...args: Parameters<typeof a.crypto.wrapKey>) => {
        if (inStep2) throw new Error("killed");
        return a.crypto.wrapKey(...args);
      },
    };
    const before = (await a.store.ops.groupOps()).length;

    await expect(rotate(a, { crypto })).rejects.toThrow("killed");

    const made = (await a.store.ops.groupOps()).slice(before).map((op) => op.structure.type);
    expect(made).toContain("key-epoch/v1"); // step 1 ran
    expect(made).not.toContain("recovery-rotate/v1");
    await syncAll(a);
    expect(await textsOn(await restore(old))).toEqual(["before the rotation"]);
  });

  it("is sent by the next cycle when killed after step 3 or 4, the commit", async () => {
    const { a, b, old } = await group();
    const crypto = { ...a.crypto, setCurrentEpoch: boom };
    const phrase = a.crypto.recovery.generatePhrase();
    const session = a.crypto.recovery.open(phrase);

    await expect(rotateRecovery(partsOf(a, world.relay(), { crypto }), session)).rejects.toThrow("killed");
    await a.restart().syncOnce();

    await syncAll(a, b);
    expect(b.crypto.currentEpochId()).toBe(a.crypto.currentEpochId());
    await expect(restore(old)).rejects.toThrow(NO_GROUP);
    expect(await textsOn(await restore(phrase))).toEqual(["before the rotation"]);
  });

  /** A transport that loses the requests `lost` picks. */
  const losing = (on: Replica, lost: (headers: readonly OpHeader[]) => boolean) => (id: string): Transport => {
    const real = partsOf(on, world.relay()).connect(id);
    return { ...real, pushHeaders: async (headers) => (lost(headers) ? Promise.reject(offline()) : real.pushHeaders(headers)) };
  };

  it("does not rotate when the wraps to the new key cannot be sent", async () => {
    const { a, b, old } = await group();

    await expect(rotate(a, { connect: losing(a, () => true) })).rejects.toThrow(NOT_ROTATED);

    await a.restart().syncOnce();
    await syncAll(b, a);
    const rotations = (await b.store.ops.groupOps()).filter((op) => op.structure.type === "recovery-rotate/v1");
    expect(rotations).toEqual([]);
    expect(await textsOn(await restore(old))).toEqual(["before the rotation"]);
  });

  /** What breaks in the second rotation, after its first push has sent what the first left waiting. */
  const breaks: [string, (real: Transport) => Transport][] = [
    ["the log cannot be read", (real) => ({ ...real, pullHeaders: async () => Promise.reject(offline()) })],
    [
      "the wraps cannot be sent",
      (real) => {
        let pulled = false;
        return {
          ...real,
          pullHeaders: async (...args) => ((pulled = true), real.pullHeaders(...args)),
          pushHeaders: async (headers) => (pulled ? Promise.reject(offline()) : real.pushHeaders(headers)),
        };
      },
    ],
  ];

  it.each(breaks)("names no older phrase as the one that counts, when %s after an unfinished rotation", async (_, cut) => {
    const { a, old } = await group();
    const first = await rotate(a, { connect: losing(a, (headers) => headers.some((h) => h.trustType === "recovery-rotate")) });
    expect(first.inForce).toBe(false);
    a.clock.advance(1_000);
    const connect = (id: string): Transport => cut(partsOf(a, world.relay()).connect(id));

    const refused = await rotate(a, { connect }).then(
      () => "rotated",
      (error: Error) => error.message,
    );

    expect(refused.startsWith(NOT_ROTATED)).toBe(true);
    expect(refused).not.toContain("still works");
    // Why no older phrase is named: the second command put the first rotation in force.
    await expect(restore(old)).rejects.toThrow(NO_GROUP);
    expect(await textsOn(await restore(first.phrase))).toEqual(["before the rotation"]);
  });

  it("says why the relay does not know yet, when the push of the rotation fails", async () => {
    const { a, b } = await group();
    const rotationLost = losing(a, (headers) => headers.some((header) => header.trustType === "recovery-rotate"));

    const done = await rotate(a, { connect: rotationLost });

    expect([done.inForce, done.notSent]).toEqual([false, "made up outage"]);
    await a.restart().syncOnce();
    await syncAll(b);
    expect(await textsOn(await restore(done.phrase))).toEqual(["before the rotation"]);
  });

  /** A transport that does `answer` instead of sending the request that holds the RecoveryRotate. */
  const answering = (on: Replica, answer: (opId: string) => Promise<never>) => (id: string): Transport => {
    const real = partsOf(on, world.relay()).connect(id);
    return {
      ...real,
      pushHeaders: async (headers) => {
        const rotation = headers.find((header) => header.trustType === "recovery-rotate");
        return rotation === undefined ? real.pushHeaders(headers) : answer(rotation.opId);
      },
    };
  };

  it("never reports a rotation the relay answered with a conflict as in force", async () => {
    const { a, old } = await group();
    const conflict = async (opId: string): Promise<never> =>
      Promise.reject(new TransportError("conflict", "made up conflict", 409, undefined, opId));

    const done = await rotate(a, { connect: answering(a, conflict) });

    expect([done.inForce, done.notSent]).toEqual([false, "the relay refused it"]);
    expect(await textsOn(await restore(old))).toEqual(["before the rotation"]);
    await expect(restore(done.phrase)).rejects.toThrow(NO_GROUP);
  });

  it("never reports a rotation that left the log as in force", async () => {
    const { a, old } = await group();
    // No relay answer takes this device's own rotation out of the log by itself: the store is made to.
    const leave = async (opId: string): Promise<never> => {
      await a.store.transact((tx) => tx.ops.discardUnpushed([opId]));
      throw offline();
    };

    const done = await rotate(a, { connect: answering(a, leave) });

    expect(done.inForce).toBe(false);
    expect(await textsOn(await restore(old))).toEqual(["before the rotation"]);
  });

  it("is refused on a device that is in no group on a relay, or not in it any more", async () => {
    const a = await world.replica();

    await expect(rotate(a)).rejects.toThrow("This device has no sync group on a relay yet.");
  });
});
