import { describe, expect, it } from "vitest";
import { applyOpsInTx } from "../../src/app/apply-ops.ts";
import { buildTrustOp } from "../../src/app/trust-ops.ts";
import { createSyncService } from "../../src/app/sync/index.ts";
import { keyEpochViews, needsRekey } from "../../src/core/trust/epochs.ts";
import { buildTrustedDevices } from "../../src/core/trust.ts";
import type { Op, Structure } from "../../src/core/op/types.ts";
import type { Transport } from "../../src/core/ports/index.ts";
import { headerSigningInput } from "@qvan-studio/facta-protocol";
import { hlcAt } from "../support/ops.ts";
import { makeKey } from "../contract/transport-world.ts";
import { enroll, START, type Replica } from "./sync/replica.ts";
import { OP, TEN_MINUTES, useWorld, write } from "./sync/world.ts";

/* The automatic re-key: the last step of a complete pull (docs/design.md, "Devices and keys"). */

const epochCount = async (on: Replica): Promise<number> =>
  (await on.store.ops.groupOps()).filter((op) => op.structure.type === "key-epoch/v1").length;

async function holdersOfCurrent(on: Replica) {
  const ops = await on.store.ops.groupOps();
  const trust = buildTrustedDevices(ops, on.crypto.group()!.recovery.signPublicKey);
  const views = keyEpochViews(ops, trust);
  const current = on.crypto.currentEpochId() as string;
  return { current, holders: views.find((v) => v.epochId === current)!.holders, dirty: needsRekey(current, views, trust) };
}

async function commit(on: Replica, structure: Structure): Promise<Op> {
  const deps = { store: on.store, clock: on.clock, deviceId: on.deviceId, syncGroupId: on.syncGroupId() };
  const op = await buildTrustOp(deps, structure);
  await on.store.transact((tx) => applyOpsInTx(tx, [op]));
  return op;
}

const remove = (on: Replica, gone: Replica) => commit(on, { type: "device-remove/v1", key: gone.deviceId });

describe("the automatic re-key", () => {
  const world = useWorld();

  async function group(size: 3 | 4) {
    const { a, b } = await world.pair();
    const c = await world.replica();
    await enroll(a, c);
    const d = await world.replica();
    if (size === 4) await enroll(a, d);
    await a.sync.syncOnce();
    await b.sync.syncOnce();
    a.clock.setWallMs(START + 1_000);
    b.clock.setWallMs(START + 2_000);
    return { a, b, c, d };
  }

  /** A removal alone, on the relay: what an older client or a cut-off command leaves. */
  async function loneRemoval() {
    const made = await group(3);
    await remove(made.a, made.c);
    await made.a.sync.push();
    return { ...made, before: await epochCount(made.b) };
  }

  it("emits one KeyEpoch after pulling a removal, and none the next time", async () => {
    const { b, c, before } = await loneRemoval();

    await b.sync.syncOnce();
    const made = await holdersOfCurrent(b);
    await b.sync.syncOnce();

    expect(await epochCount(b)).toBe(before + 1);
    expect(made.holders).not.toContain(c.deviceId);
    expect(made.dirty).toBe(false);
    expect(await b.store.sync.outboxCount(b.deviceId)).toBe(0);
    expect(b.logs.filter((e) => e.event === "rekeyed")).toHaveLength(1);
  });

  it("converges when two devices remove two different devices at once", async () => {
    const { a, b, c, d } = await group(4);
    await remove(a, c);
    await remove(b, d);

    for (const on of [a, b, a, b]) await on.sync.syncOnce();

    const [onA, onB] = [await holdersOfCurrent(a), await holdersOfCurrent(b)];
    expect(onA.current).toBe(onB.current);
    expect(onA.holders).not.toContain(c.deviceId);
    expect(onA.holders).not.toContain(d.deviceId);
    expect(onA.dirty).toBe(false);
  });

  it("is not run by the removed device", async () => {
    const { c, before } = await loneRemoval();
    await c.sync.pull();
    expect(await epochCount(c)).toBe(before);
  });

  it("waits while a join is unchecked", async () => {
    const { b, before } = await loneRemoval();
    await createSyncService({ ...b.deps(), joinPending: () => true }).pull();
    expect(await epochCount(b)).toBe(before);
  });

  it("writes nothing in a dry run", async () => {
    const { b, before } = await loneRemoval();
    // The removal is stored already, so a re-key has something to do.
    await createSyncService({ ...b.deps(), joinPending: () => true }).pull();
    await b.sync.pull({ dryRun: true });
    expect(await epochCount(b)).toBe(before);
  });

  it("waits for a pull that reached the last page", async () => {
    const { b, before } = await loneRemoval();
    const endless: Transport = {
      ...b.transport,
      pullHeaders: async (since, limit) => ({ ...(await b.transport.pullHeaders(since, limit)), more: true }),
    };
    await b.restart(endless).pull();
    expect(await epochCount(b)).toBe(before);
  });

  const recipientsOf = async (on: Replica, epochId: string): Promise<string[]> =>
    (await on.store.ops.groupOps()).flatMap((op) =>
      op.structure.type === "key-epoch/v1" && op.structure.epochId === epochId
        ? op.structure.wrappedKeys.map((wrap) => wrap.recipient)
        : [],
    );

  it("is not held back by a device-add header that nothing backs", async () => {
    const { b, c, before } = await loneRemoval();
    const stranger = makeKey();
    const unsigned = {
      v: 1 as const,
      opId: OP,
      hlc: hlcAt(START + 60_000),
      deviceId: stranger.publicKey,
      syncGroupId: b.syncGroupId(),
      structureHash: "A".repeat(43),
      contentHash: "A".repeat(43),
      trustType: "device-add" as const,
      subjectKey: c.deviceId,
      signerKey: stranger.publicKey,
    };
    await b.transport.pushHeaders([{ ...unsigned, signature: stranger.sign(headerSigningInput(unsigned)) }]);

    await b.sync.syncOnce();

    expect(await epochCount(b)).toBeGreaterThan(before);
    expect((await holdersOfCurrent(b)).holders).not.toContain(c.deviceId);
  });

  /** A adds a device and wraps the current epoch to it; the add's body does not arrive. */
  async function addWithheld() {
    const { a, b, c } = await group(3);
    const late = makeKey().publicKey;
    const added = await commit(a, {
      type: "device-add/v1",
      key: late,
      kemPublicKey: c.crypto.device().kemPublicKey,
      name: "new",
    });
    const current = a.crypto.currentEpochId() as string;
    const wrapped = a.crypto.wrapKey(current, c.crypto.device().kemPublicKey);
    await commit(a, { type: "key-epoch/v1", epochId: current, wrappedKeys: [{ recipient: late, wrapped }] });
    let body: Uint8Array | undefined;
    const withheld: Transport = {
      ...a.transport,
      putBody: async (opId, part, bytes) => {
        if (opId === added.opId && part === "structure") body = bytes;
        else await a.transport.putBody(opId, part, bytes);
      },
    };
    await a.restart(withheld).push();
    return { a, b, c, late, added, current, send: () => a.transport.putBody(added.opId, "structure", body!) };
  }

  it("makes no epoch for an added device whose DeviceAdd is held, however many cycles run", async () => {
    const { a, b } = await addWithheld();
    await b.sync.syncOnce();
    const before = await epochCount(b);

    for (let cycle = 0; cycle < 10; cycle++) for (const on of [a, b]) await on.sync.syncOnce();

    expect(await epochCount(b)).toBe(before);
  });

  it("re-keys while a DeviceAdd is held for its body, and wraps to that device once it applies", async () => {
    const { a, b, c, late, current, send } = await addWithheld();
    await remove(a, c);
    await a.sync.push();

    await b.sync.syncOnce();
    const next = b.crypto.currentEpochId() as string;
    expect(next).not.toBe(current);
    expect(await recipientsOf(b, next)).not.toContain(late);

    await send();
    b.clock.advance(TEN_MINUTES);
    await b.sync.syncOnce();
    expect(await recipientsOf(b, next)).toContain(late);
    expect((await holdersOfCurrent(b)).dirty).toBe(false);
  });

  it("seals with the new epoch after a crash between the commit and taking it up", async () => {
    const { a, b } = await loneRemoval();
    const old = b.crypto.currentEpochId();
    const crash = { ...b.crypto, setCurrentEpoch: async () => Promise.reject(new Error("made up crash")) };
    await expect(createSyncService({ ...b.deps(), crypto: crash }).pull()).rejects.toThrow("made up crash");
    expect(b.crypto.currentEpochId()).toBe(old);

    await write(b, "Written after the crash");
    await b.restart().push();

    expect(b.crypto.currentEpochId()).not.toBe(old);
    await a.sync.pull();
    expect(a.crypto.currentEpochId()).toBe(b.crypto.currentEpochId());
  });

  it("wraps again for the current recovery key an epoch that has no wrap to it", async () => {
    const { b } = await group(3);
    const early = await b.crypto.createEpoch();
    await commit(b, {
      type: "key-epoch/v1",
      epochId: early,
      wrappedKeys: [{ recipient: b.deviceId, wrapped: b.crypto.wrapKey(early, b.crypto.device().kemPublicKey) }],
    });
    const recovery = b.crypto.group()!.recovery.signPublicKey;

    await b.sync.syncOnce();

    const wraps = (await b.store.ops.groupOps()).filter(
      (op) => op.structure.type === "key-epoch/v1" && op.structure.epochId === early,
    );
    const recipients = wraps.flatMap((op) => (op.structure.type === "key-epoch/v1" ? op.structure.wrappedKeys : []));
    expect(recipients.map((k) => k.recipient)).toContain(recovery);
  });
});
