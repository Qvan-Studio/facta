import { describe, expect, it } from "vitest";
import { removeDevices } from "../../src/app/device-remove.ts";
import { resetDevice } from "../../src/app/device-reset.ts";
import { restoreGroup, type RestoreUi } from "../../src/app/recovery-restore.ts";
import { draftSyncIdentity } from "../../src/app/sync-identity.ts";
import { createSyncService } from "../../src/app/sync/index.ts";
import { syncDepsFor } from "../../src/app/sync-parts.ts";
import { reduceGroup } from "../../src/core/reduce/reduce-group.ts";
import { memoryOf, partsOf } from "./command-parts.ts";
import { CTX, enroll, SCOPE, START, type Replica } from "./sync/replica.ts";
import { useWorld } from "./sync/world.ts";

/* A new id whose DeviceAdd is sealed with an epoch another device was never given: that device must
 * still take the wraps the new id sends it, or it stays apart for good. */

const NOW = START + 1_000;
const keepAll: RestoreUi = { confirmDiscard: async () => true, confirmRemoval: async () => false, write: () => undefined };
const force = { force: true, localConfirmed: false, time: String };

describe("a device that cannot open the DeviceAdd of the id that has to wrap for it", () => {
  const world = useWorld();

  async function group() {
    const [a, b, c] = [await world.replica(), await world.replica(), await world.replica()];
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const draft = draftSyncIdentity({ crypto: a.crypto, store: a.store, clock: a.clock, device }, { deviceName: "laptop" });
    await draft.commit();
    await a.sync.registerGroup();
    await enroll(a, b);
    await enroll(a, c);
    for (const on of [a, b, c, a, b]) await on.sync.syncOnce();
    for (const on of [a, b, c]) on.clock.setWallMs(NOW);
    return { a, b, c, phrase: draft.phrase };
  }

  const depsOf = (on: Replica, sync: ReturnType<typeof serviceOf> | null) => {
    const { store, crypto, clock } = on;
    const deviceId = crypto.device().deviceId;
    return { store, crypto, clock, deviceId, syncGroupId: on.syncGroupId(), log: () => undefined, sync };
  };
  const serviceOf = (on: Replica) =>
    createSyncService(
      syncDepsFor(partsOf(on, world.relay()), { deviceId: on.crypto.device().deviceId, syncGroupId: on.syncGroupId() }),
    );

  async function pairedBy(host: Replica): Promise<Replica> {
    const joiner = await world.replica();
    joiner.clock.setWallMs(NOW);
    await enroll(host, joiner);
    return joiner;
  }

  const rounds = async (replicas: readonly Replica[]) => {
    for (let round = 0; round < 8; round++) {
      for (const on of replicas) await serviceOf(on).syncOnce();
      for (const on of replicas) on.clock.advance(60_000);
    }
  };

  const remember = async (on: Replica, text: string) =>
    (await memoryOf(on).remember(CTX, { text, scope: SCOPE, source: "manual" })).id;
  const textsOn = async (on: Replica) =>
    (await on.store.memories.heads({}, { limit: 50 })).items.map((m) => m.content?.text).sort();

  async function converged(replicas: readonly Replica[], texts: readonly string[]) {
    const current = replicas[0]!.crypto.currentEpochId()!;
    const trustOn = async (on: Replica) =>
      reduceGroup(await on.store.ops.groupOps(), on.crypto.group()!.recovery.signPublicKey).trust.trusted;
    const trusted = await trustOn(replicas[0]!);
    for (const on of replicas) {
      expect(await trustOn(on)).toEqual(trusted);
      expect(on.crypto.currentEpochId()).toBe(current);
      expect(await textsOn(on)).toEqual([...texts].sort());
      expect(await on.store.sync.pending()).toEqual([]);
    }
  }

  async function writeAndConverge(replicas: readonly Replica[]) {
    for (const [index, on] of replicas.entries()) await remember(on, `written on ${index}`);
    await rounds(replicas);
    await converged(replicas, replicas.map((_, index) => `written on ${index}`));
  }

  it("catches up after a reset that followed a removal it was paired during", async () => {
    const { a, b, c } = await group();
    await removeDevices(depsOf(a, null), [c.deviceId]);
    const n = await pairedBy(b);
    await resetDevice(partsOf(a, world.relay()), force);

    await rounds([b, n, a]);

    await writeAndConverge([b, n, a]);
  });

  it("catches up after a restore that followed a removal it was paired during", async () => {
    const { a, b, c, phrase } = await group();
    await removeDevices(depsOf(a, a.sync), [c.deviceId]);
    const n = await pairedBy(b); // B has not pulled: N is given the old epoch only
    const x = await world.replica();
    x.clock.setWallMs(NOW + 1_000);
    const session = x.crypto.recovery.open(phrase);
    const deps = { ...partsOf(x, world.relay()), saveRelay: async () => undefined };
    await restoreGroup(deps, keepAll, { session, group: null, deviceName: "new laptop" });
    session.dispose();

    await rounds([x, n, a, b]);

    await writeAndConverge([x, n, a, b]);
  });

  it("catches up when the device that paired it was removed before it synced again", async () => {
    const { a, b, c } = await group();
    await removeDevices(depsOf(a, a.sync), [c.deviceId]);
    await resetDevice(partsOf(a, world.relay()), force);
    const j = await pairedBy(b); // B has not pulled since
    a.clock.advance(60_000);
    await removeDevices(depsOf(a, serviceOf(a)), [b.deviceId]);

    await rounds([a, j]);

    await writeAndConverge([a, j]);
  });
});
