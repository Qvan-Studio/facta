import { beforeEach, describe, expect, it } from "vitest";
import { createMemoryRelay, type MemoryRelay } from "../../src/adapters/transport-memory/index.ts";
import { applyOpsInTx } from "../../src/app/apply-ops.ts";
import { removeDevices, type DeviceRemoveDeps } from "../../src/app/device-remove.ts";
import { DeviceCommandError } from "../../src/app/device-errors.ts";
import { draftSyncIdentity } from "../../src/app/sync-identity.ts";
import { buildTrustOp } from "../../src/app/trust-ops.ts";
import type { Op, Structure } from "../../src/core/op/types.ts";
import { CryptoError, type Crypto, type Envelope } from "../../src/core/ports/index.ts";
import { FakeClock } from "../support/fake-clock.ts";
import { useTempDirs } from "../support/temp-dir.ts";
import { enroll, makeReplica, START, type Replica } from "./sync/replica.ts";
import { offline, write } from "./sync/world.ts";

/* `removeDevices`: the DeviceRemove and the new epoch behind `facta device remove`. */

const depsOf = (on: Replica, extra: Partial<DeviceRemoveDeps> = {}): DeviceRemoveDeps => ({
  store: on.store,
  crypto: on.crypto,
  clock: on.clock,
  deviceId: on.deviceId,
  syncGroupId: on.syncGroupId(),
  log: (event) => void on.logs.push(event),
  sync: on.sync,
  ...extra,
});

const opsOfType = async (on: Replica, type: Structure["type"]): Promise<readonly Op[]> =>
  (await on.store.ops.groupOps()).filter((op) => op.structure.type === type);

async function commit(on: Replica, structure: Structure, clock = on.clock): Promise<Op> {
  const deps = { store: on.store, clock, deviceId: on.deviceId, syncGroupId: on.syncGroupId() };
  const op = await buildTrustOp(deps, structure);
  await on.store.transact((tx) => applyOpsInTx(tx, [op]));
  return op;
}

/** A clock that takes no notice of other stamps: no production clock does this, so these paths are defensive. */
function deafClock(wallMs: number): FakeClock {
  const clock = new FakeClock(wallMs, 7);
  clock.observe = () => undefined;
  return clock;
}

const structureOf = async (on: Replica, opId: string): Promise<Envelope> => (await on.store.sync.envelope(opId))!;

const openWith = (crypto: Crypto, { header, structureCiphertext }: Envelope): string => {
  try {
    crypto.open({ opId: header.opId, part: "structure", blob: structureCiphertext });
    return "opened";
  } catch (error) {
    return (error as CryptoError).code;
  }
};

describe("removeDevices", () => {
  const tempDir = useTempDirs();
  let relay: MemoryRelay;
  beforeEach(() => {
    relay = createMemoryRelay();
  });
  const replica = async () => makeReplica(await tempDir(), (client) => relay.transportFor(client));

  /** A with a phrase, B and C in its group, all caught up. */
  async function group() {
    const [a, b, c] = [await replica(), await replica(), await replica()];
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const draft = draftSyncIdentity({ crypto: a.crypto, store: a.store, clock: a.clock, device }, { deviceName: "laptop" });
    await draft.commit();
    await a.sync.registerGroup();
    await enroll(a, b);
    await enroll(a, c);
    for (const on of [a, b, c]) await on.sync.syncOnce();
    a.clock.setWallMs(START + 1_000);
    b.clock.setWallMs(START + 1_000);
    return { a, b, c, phrase: draft.phrase };
  }

  async function exactlyOneRemoval(a: Replica, b: Replica, gone: Replica): Promise<void> {
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    for (const on of [a, b]) expect((await opsOfType(on, "device-remove/v1")).length).toBe(1);
    expect(a.crypto.currentEpochId()).toBe(b.crypto.currentEpochId());
    expect(gone.crypto.epochIds()).not.toContain(a.crypto.currentEpochId());
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(0);
  }

  it("cuts the removed device off from what is written afterwards, and nobody else", async () => {
    const { a, b, c, phrase } = await group();

    expect(await removeDevices(depsOf(a), [c.deviceId])).toEqual({ removed: [c.deviceId], notSent: null });
    const id = await write(a, "Written after the removal");
    await a.sync.push();
    await b.sync.pull();

    const sealed = await structureOf(b, id);
    expect(openWith(b.crypto, sealed)).toBe("opened");
    expect(openWith(c.crypto, sealed)).toBe("unknown-epoch");
    const recovered = await replica();
    const session = recovered.crypto.recovery.open(phrase);
    for (const op of await opsOfType(a, "key-epoch/v1")) {
      if (op.structure.type !== "key-epoch/v1") continue;
      const wrap = op.structure.wrappedKeys.find((k) => k.recipient === session.publicKeys.signPublicKey);
      if (wrap !== undefined) await session.unwrapKey(op.structure.epochId, wrap.wrapped);
    }
    session.dispose();
    expect(openWith(recovered.crypto, sealed)).toBe("opened");
  });

  it("leaves in one request, removal first", async () => {
    const { a, c } = await group();
    await write(a, "Not sent yet");
    const requests: string[][] = [];
    const sync = a.restart({
      ...a.transport,
      pushHeaders: (headers) => (requests.push(headers.map((h) => h.trustType ?? "memory")), a.transport.pushHeaders(headers)),
    });

    await removeDevices(depsOf(a, { sync }), [c.deviceId]);

    expect(requests).toEqual([["device-remove", "key-epoch"], ["memory"]]);
  });

  it("is not reported as sent when the relay refused it, however much else it refused", async () => {
    const { a, c } = await group();
    // Three other ops are refused after the removal is, so they are newer than it.
    const push = async (): Promise<never> => {
      const sent = await a.store.sync.outbox(a.deviceId, 10);
      const removal = sent.find((entry) => entry.op.structure.type === "device-remove/v1")!.opId;
      const others = [1, 2, 3].map((n) => `01900000-0000-7000-8000-00000000000${n}`);
      await a.store.transact((tx) => {
        tx.sync.setPushState([removal], "conflict");
        tx.sync.setPushState(sent.map((e) => e.opId).filter((id) => id !== removal), "complete");
        for (const [at, opId] of [removal, ...others].entries()) {
          tx.sync.recordRejected({ opId, deviceId: a.deviceId, why: "conflict", at });
        }
      });
      return undefined as never;
    };

    const done = await removeDevices(depsOf(a, { sync: { pull: a.sync.pull, push } }), [c.deviceId]);

    expect(done.notSent).toBe("the relay has not taken it yet");
  });

  it.each([
    ["this device", "a", 'This is the current device. Use "facta device reset" to give it a new identity.'],
    ["a device that is not in the group", "none", "That device is not in the group any more."],
  ])("refuses %s", async (_name, which, message) => {
    const { a } = await group();
    const target = which === "a" ? a.deviceId : "Z".repeat(43);
    const before = (await a.store.ops.groupOps()).length;

    await expect(removeDevices(depsOf(a), [target])).rejects.toThrow(new DeviceCommandError(message));

    expect((await a.store.ops.groupOps()).length).toBe(before);
  });

  it("refuses on a device that is no longer in the group itself", async () => {
    const { b, c } = await group();
    await commit(c, { type: "device-remove/v1", key: c.deviceId });
    const local = removeDevices(depsOf(c, { sync: null }), [b.deviceId]);
    await expect(local).rejects.toThrow("This device is not in the sync group any more.");
    // With a relay the pull says it first, and nothing is written.
    await expect(removeDevices(depsOf(c), [b.deviceId])).rejects.toThrow("This device was removed from the sync group");
  });

  it("refuses without a group on a relay", async () => {
    const lone = await replica();
    await expect(removeDevices(depsOf(lone, { sync: null }), ["Z".repeat(43)])).rejects.toThrow("no sync group");
  });

  it("refuses a device whose add is dated after the removal", async () => {
    const { a, c } = await group();
    const added = "N".repeat(43);
    const later = new FakeClock(START + 60_000, 9);
    await commit(a, { type: "device-add/v1", key: added, kemPublicKey: c.crypto.device().kemPublicKey, name: "n" }, later);

    const removal = removeDevices(depsOf(a, { clock: deafClock(START + 1_000), sync: null }), [added]);

    await expect(removal).rejects.toThrow("added with a clock far ahead");
    expect(await opsOfType(a, "device-remove/v1")).toEqual([]);
  });

  it("wraps again an epoch the removed device dated after its removal, so recovery still finds it", async () => {
    const { a, c, phrase } = await group();
    const dated = await c.crypto.createEpoch();
    const recovery = c.crypto.group()!.recovery;
    const wrappedKeys = [
      { recipient: a.deviceId, wrapped: c.crypto.wrapKey(dated, a.crypto.device().kemPublicKey) },
      { recipient: recovery.signPublicKey, wrapped: c.crypto.wrapKey(dated, recovery.kemPublicKey) },
    ];
    c.clock.setWallMs(START + 60_000);
    await commit(c, { type: "key-epoch/v1", epochId: dated, wrappedKeys });
    await c.sync.push();
    await a.sync.pull();

    await removeDevices(depsOf(a, { clock: deafClock(START + 1_000), sync: null }), [c.deviceId]);

    const session = (await replica()).crypto.recovery.open(phrase);
    const wraps = (await opsOfType(a, "key-epoch/v1")).flatMap((op) =>
      op.deviceId === a.deviceId && op.structure.type === "key-epoch/v1" && op.structure.epochId === dated
        ? op.structure.wrappedKeys.filter((k) => k.recipient === session.publicKeys.signPublicKey)
        : [],
    );
    expect(wraps).toHaveLength(1);
    await expect(session.unwrapKey(dated, wraps[0]!.wrapped)).resolves.toBeUndefined();
    expect(a.crypto.currentEpochId()).not.toBe(dated);
  });

  describe("killed part way", () => {
    const crash = (): Promise<never> => Promise.reject(new Error("made up crash"));

    it("after the new epoch key: nothing changed, and running it again works", async () => {
      const { a, b, c } = await group();
      const broken = { ...a.store, transact: crash } as typeof a.store;

      await expect(removeDevices(depsOf(a, { store: broken, sync: null }), [c.deviceId])).rejects.toThrow("made up crash");
      expect(await opsOfType(a, "device-remove/v1")).toEqual([]);

      await removeDevices(depsOf(a), [c.deviceId]);
      await exactlyOneRemoval(a, b, c);
    });

    it.each([
      ["after the commit", (a: Replica) => ({ crypto: { ...a.crypto, setCurrentEpoch: crash } })],
      ["after taking up the epoch", (a: Replica) => ({ sync: { pull: () => a.sync.pull(), push: crash } })],
    ])("%s: the next cycle sends both and takes up the epoch", async (_name, breaking) => {
      const { a, b, c } = await group();

      await expect(removeDevices(depsOf(a, breaking(a)), [c.deviceId])).rejects.toThrow("made up crash");
      await expect(removeDevices(depsOf(a, { sync: null }), [c.deviceId])).rejects.toThrow("not in the group");

      await exactlyOneRemoval(a, b, c);
    });

    it("offline at the push: says why, and the next cycle sends it", async () => {
      const { a, b, c } = await group();
      relay.failNext("pushHeaders", offline());

      expect(await removeDevices(depsOf(a), [c.deviceId])).toEqual({ removed: [c.deviceId], notSent: "made up outage" });

      await exactlyOneRemoval(a, b, c);
    });
  });

  it("goes on when the pull fails", async () => {
    const { a, c } = await group();
    relay.failNext("pullHeaders", offline());
    expect(await removeDevices(depsOf(a), [c.deviceId])).toMatchObject({ notSent: null });
  });

  it("says that no relay is configured", async () => {
    const { a, c } = await group();
    expect(await removeDevices(depsOf(a, { sync: null }), [c.deviceId])).toEqual({
      removed: [c.deviceId],
      notSent: "no relay configured",
    });
    expect(await a.store.sync.outboxCount(a.deviceId)).toBe(2);
  });
});
