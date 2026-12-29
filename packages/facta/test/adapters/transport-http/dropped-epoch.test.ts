import { describe, expect, it } from "vitest";
import { rotateRecovery } from "../../../src/app/recovery-rotate.ts";
import { discardRefused } from "../../../src/app/sync/discard.ts";
import { pushOnly } from "../../../src/app/sync/push.ts";
import { syncDepsFor } from "../../../src/app/sync-parts.ts";
import { buildTrustOp } from "../../../src/app/trust-ops.ts";
import { applyOpsInTx } from "../../../src/app/apply-ops.ts";
import { TransportError, type Transport } from "../../../src/core/ports/index.ts";
import type { Replica } from "../../app/sync/replica.ts";
import { useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { testDeviceId } from "../../support/ops.ts";
import { useNearlyFull } from "./full-relay.ts";
import { partsOver, realGroup, remember, remove, restore, serviceOver, textsOn } from "./real-group.ts";

/* A KeyEpoch that never reaches the relay must take no memory with it. */

const down = () => Promise.reject(new TransportError("offline", "made up outage"));
const offline = (real: Transport): Transport => ({ ...real, pullHeaders: down, pushHeaders: down });

describe("memories written while a key epoch waits to be sent, over the real relay", { timeout: 120_000 }, () => {
  const relays = useRelays();
  const nearlyFull = useNearlyFull();
  const tempDir = useTempDirs();

  it("reach the others when the relay will never take that epoch", async () => {
    const { url } = await relays();
    const { devices, phrase, replica } = await realGroup(url, tempDir, 3);
    const [a, b, c] = devices as [Replica, Replica, Replica];
    b.clock.setWallMs(Date.now() + 1_000);
    await remove(b, a.deviceId, { url });
    a.clock.setWallMs(Date.now() + 2_000);
    await remember(a, "written before its removal");
    await remove(a, c.deviceId, { url, spy: offline }); // A does not know it was removed
    await remember(a, "written after its removal");
    a.clock.setWallMs(Date.now() + 3_000);
    await restore(a, phrase, { url });
    for (let cycle = 0; cycle < 3; cycle++) for (const on of [a, b]) await serviceOver(on, { url }).syncOnce();

    const fresh = await replica();
    fresh.clock.setWallMs(Date.now() + 5_000);
    await restore(fresh, phrase, { url });

    const both = ["written after its removal", "written before its removal"];
    expect(await textsOn(b)).toEqual(both);
    expect(await textsOn(fresh)).toEqual(both);
    expect(await b.store.sync.pending()).toEqual([]);
  });

  it("reach the others when a rotation has to wait behind them", async () => {
    const relay = await relays();
    const { devices } = await realGroup(relay.url, tempDir, 2);
    const [a, b] = devices as [Replica, Replica];
    const url = await nearlyFull(relay.dataDir, 90_000);
    // Written while the rotation runs, as an agent can, and at one wall time: there is no room to
    // stamp the rotation ahead of them.
    let written = false;
    const spy = (real: Transport): Transport => ({
      ...real,
      putBody: async (opId, part, bytes) => {
        if (!written) {
          written = true;
          for (let i = 0; i < 160; i++) await remember(a, `memory ${String(i).padStart(3, "0")}`);
        }
        return real.putBody(opId, part, bytes);
      },
    });
    const session = a.crypto.recovery.open(a.crypto.recovery.generatePhrase());
    const outcome = await rotateRecovery(partsOver(a, { url, spy }), session).catch((error: Error) => error);
    session.dispose();
    // Not taken back, and not sent past them: it goes out after them once there is room.
    expect(outcome).toEqual({ inForce: false, notSent: "older changes of this device are still waiting to be sent" });

    for (let cycle = 0; cycle < 3; cycle++) for (const on of [a, b]) await serviceOver(on, { url: relay.url }).syncOnce();

    expect((await b.store.memories.heads({}, { limit: 200 })).items).toHaveLength(160);
    expect((await b.store.ops.groupOps()).map((op) => op.structure.type)).toContain("recovery-rotate/v1");
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
    expect((await b.store.sync.pending()).map((entry) => entry.reason.kind)).toEqual([]);
  });
});

describe("the key of an epoch that no op names any more, over the real relay", { timeout: 120_000 }, () => {
  const relays = useRelays();
  const tempDir = useTempDirs();

  async function alone() {
    const { url } = await relays();
    const { devices } = await realGroup(url, tempDir, 1);
    const [a] = devices as [Replica];
    a.clock.setWallMs(Date.now() + 1_000);
    return { a, url };
  }

  /** A relay that has no room for the header that would make a rotation count. */
  const noRoom = (real: Transport): Transport => ({
    ...real,
    pushHeaders: async (headers) => {
      if (headers.some((header) => header.trustType === "recovery-rotate")) {
        throw new TransportError("over-quota", "made up: full");
      }
      return real.pushHeaders(headers);
    },
  });

  const namedOn = async (on: Replica) => [
    ...new Set(
      (await on.store.ops.groupOps()).flatMap((op) => (op.structure.type === "key-epoch/v1" ? [op.structure.epochId] : [])),
    ),
  ];

  /*
   * The wraps of step 1 stay on the relay, so the next pull replaces the epoch that the unused phrase
   * opens. Those re-keys are sent and keep their keys; the rotations themselves must add none.
   */
  it("keeps no key of the ten rotations that a full relay turned away", async () => {
    const { a, url } = await alone();
    const held = a.crypto.epochIds().length;

    for (let i = 0; i < 10; i++) {
      const session = a.crypto.recovery.open(a.crypto.recovery.generatePhrase());
      await expect(rotateRecovery(partsOver(a, { url, spy: noRoom }), session)).rejects.toThrow(
        "This rotation did not happen",
      );
      session.dispose();
      a.clock.advance(1_000);
      if (i === 0) expect(a.crypto.epochIds()).toHaveLength(held);
    }

    const rekeys = a.logs.filter((event) => event.event === "rekeyed").length;
    expect(a.crypto.epochIds()).toHaveLength(held + rekeys);
    expect([...a.crypto.epochIds()].sort()).toEqual((await namedOn(a)).sort());
  });

  /** A KeyEpoch of `a` that waits to be sent, and a memory written after it, which it seals. */
  async function waitingEpoch(a: Replica) {
    const epochId = await a.crypto.createEpoch();
    const wrapped = a.crypto.wrapKey(epochId, a.crypto.device().kemPublicKey);
    const as = { store: a.store, clock: a.clock, deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const op = await buildTrustOp(as, { type: "key-epoch/v1", epochId, wrappedKeys: [{ recipient: a.deviceId, wrapped }] });
    await a.store.transact((tx) => applyOpsInTx(tx, [op]));
    await a.crypto.setCurrentEpoch(epochId);
    a.clock.advance(1_000);
    const memory = await remember(a, "sealed with the waiting epoch");
    const memoryOpId = (await a.store.sync.outbox(a.deviceId, 10)).find((e) => e.op.structure.type === "remember/v1")!.opId;
    return { epochId, opId: op.opId, memory, memoryOpId };
  }

  const depsOf = (a: Replica, url: string, spy?: (real: Transport) => Transport) =>
    syncDepsFor(partsOver(a, { url, ...(spy === undefined ? {} : { spy }) }), {
      deviceId: a.deviceId,
      syncGroupId: a.syncGroupId(),
    });

  const discard = (a: Replica, opId: string) =>
    discardRefused({ store: a.store, crypto: a.crypto, localDeviceId: a.deviceId, log: () => undefined }, [opId]);

  it("is taken out when nothing was sealed with it", async () => {
    const { a } = await alone();
    const { epochId, opId } = await waitingEpoch(a);

    await discard(a, opId);

    expect(a.crypto.epochIds()).not.toContain(epochId);
  });

  it("stays when it sealed something the relay has", async () => {
    const { a, url } = await alone();
    const { epochId, opId, memoryOpId } = await waitingEpoch(a);
    await pushOnly(depsOf(a, url), memoryOpId);

    await discard(a, opId);

    expect(a.crypto.epochIds()).toContain(epochId);
  });

  it("stays when the answer to what it sealed was lost", async () => {
    const { a, url } = await alone();
    const { epochId, opId, memoryOpId } = await waitingEpoch(a);
    const lost = (real: Transport): Transport => ({
      ...real,
      pushHeaders: async (headers) => {
        await real.pushHeaders(headers);
        throw new TransportError("offline", "made up: the answer was lost");
      },
    });
    await expect(pushOnly(depsOf(a, url, lost), memoryOpId)).rejects.toThrow("the answer was lost");

    await discard(a, opId);

    expect(a.crypto.epochIds()).toContain(epochId);
  });

  it("stays when a device was added since, which pairing hands every key to", async () => {
    const { a } = await alone();
    const { epochId, opId } = await waitingEpoch(a);
    a.clock.advance(1_000);
    const as = { store: a.store, clock: a.clock, deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const kemPublicKey = a.crypto.device().kemPublicKey;
    const add = await buildTrustOp(as, { type: "device-add/v1", key: testDeviceId("joiner"), kemPublicKey, name: "new" });
    await a.store.transact((tx) => applyOpsInTx(tx, [add]));

    await discard(a, opId);

    expect(a.crypto.epochIds()).toContain(epochId);
  });
});
