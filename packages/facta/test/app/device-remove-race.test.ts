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

/* A removal that runs while another device joins, restores or resets: everyone must still end with
 * the same trusted list, the same current epoch and every memory, and the removed device with none. */

const NOW = START + 1_000;
const keepAll: RestoreUi = { confirmDiscard: async () => true, confirmRemoval: async () => false, write: () => undefined };

describe("a removal that races another change of the group", () => {
  const world = useWorld();

  async function group() {
    const [a, b, c] = [await world.replica(), await world.replica(), await world.replica()];
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const draft = draftSyncIdentity({ crypto: a.crypto, store: a.store, clock: a.clock, device }, { deviceName: "laptop" });
    await draft.commit();
    await a.sync.registerGroup();
    await enroll(a, b);
    await enroll(a, c);
    for (const on of [a, b, c]) await on.sync.syncOnce();
    for (const on of [a, b, c]) on.clock.setWallMs(NOW);
    return { a, b, c, phrase: draft.phrase };
  }

  /** A removal that is committed but not sent: the next sync of `from` sends it. */
  const removeUnsent = async (from: Replica, gone: Replica) => {
    const { store, crypto, clock, deviceId } = from;
    const deps = { store, crypto, clock, deviceId, syncGroupId: from.syncGroupId(), log: () => undefined, sync: null };
    await removeDevices(deps, [gone.deviceId]);
  };

  /** The service of a replica under the id its key file has now. */
  const serviceOf = (on: Replica) =>
    createSyncService(
      syncDepsFor(partsOf(on, world.relay()), { deviceId: on.crypto.device().deviceId, syncGroupId: on.syncGroupId() }),
    );

  const rounds = async (replicas: readonly Replica[]) => {
    for (let round = 0; round < 5; round++) for (const on of replicas) await serviceOf(on).syncOnce();
  };

  const remember = async (on: Replica, text: string) =>
    (await memoryOf(on).remember(CTX, { text, scope: SCOPE, source: "manual" })).id;

  const textsOn = async (on: Replica) =>
    (await on.store.memories.heads({}, { limit: 50 })).items.map((m) => m.content?.text).sort();

  async function converged(replicas: readonly Replica[], gone: Replica, texts: readonly string[]) {
    const trusted = replicas.map((on) => on.crypto.device().deviceId).sort();
    const current = replicas[0]!.crypto.currentEpochId()!;
    for (const on of replicas) {
      const recoveryKey = on.crypto.group()!.recovery.signPublicKey;
      expect(reduceGroup(await on.store.ops.groupOps(), recoveryKey).trust.trusted).toEqual(trusted);
      expect(on.crypto.currentEpochId()).toBe(current);
      expect(await textsOn(on)).toEqual([...texts].sort());
      expect(await on.store.sync.pending()).toEqual([]);
    }
    expect(gone.crypto.epochIds()).not.toContain(current);
  }

  it("lets a device paired before the pull learn of the removal and read everything", async () => {
    const { a, b, c } = await group();
    await removeUnsent(a, c);
    await remember(a, "written after the removal");
    await a.sync.syncOnce();
    const j = await world.replica();
    j.clock.setWallMs(NOW);
    await enroll(b, j);
    await rounds([a, b, j]);
    await remember(j, "written on the new device");
    await rounds([a, b, j]);

    await converged([a, b, j], c, ["written after the removal", "written on the new device"]);
  });

  it("does the same for a device restored before the removal arrived", async () => {
    const { a, b, c, phrase } = await group();
    await removeUnsent(a, c);
    await remember(a, "written after the removal");
    const r = await world.replica();
    r.clock.setWallMs(NOW + 1_000);
    const session = r.crypto.recovery.open(phrase);
    const deps = { ...partsOf(r, world.relay()), saveRelay: async () => undefined };
    await restoreGroup(deps, keepAll, { session, group: null, deviceName: "new laptop" });
    session.dispose();
    await rounds([a, b, r]);

    await converged([a, b, r], c, ["written after the removal"]);
  });

  it("does the same for a device that resets its id before the removal arrived", async () => {
    const { a, b, c } = await group();
    await removeUnsent(a, c);
    await remember(a, "written after the removal");
    await resetDevice(partsOf(b, world.relay()), { force: true, localConfirmed: false, time: String });
    await rounds([a, b]);

    await converged([a, b], c, ["written after the removal"]);
  });

  it("opens a wrap still addressed to the id it had before the reset", async () => {
    const { a, b, c } = await group();
    await removeUnsent(a, c);
    await resetDevice(partsOf(b, world.relay()), { force: true, localConfirmed: false, time: String });
    await remember(a, "written after the removal");
    await a.sync.push(); // A has not seen the reset: its epoch is wrapped to B's old id, and A repairs nothing

    await serviceOf(b).pull();

    expect(await textsOn(b)).toEqual(["written after the removal"]);
  });

  it("shows the removal to a new device before anyone has wrapped the new epoch for it", async () => {
    const { a, b, c } = await group();
    await removeUnsent(a, c);
    await a.sync.push();
    const j = await world.replica();
    j.clock.setWallMs(NOW);
    await enroll(b, j); // B has not pulled: J is given the old epoch only

    await j.sync.pull();

    const recoveryKey = j.crypto.group()!.recovery.signPublicKey;
    const { trusted } = reduceGroup(await j.store.ops.groupOps(), recoveryKey).trust;
    expect(trusted).not.toContain(c.deviceId);
  });
});
