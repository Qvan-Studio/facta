import { describe, expect, it } from "vitest";
import { applyOpsInTx } from "../../../src/app/apply-ops.ts";
import { DeviceRefusedError } from "../../../src/app/sync/refused.ts";
import { buildTrustOp } from "../../../src/app/trust-ops.ts";
import { TransportError, type Transport } from "../../../src/core/ports/index.ts";
import { reduceGroup } from "../../../src/core/reduce/reduce-group.ts";
import { commitDeviceRemove } from "../lone-removal.ts";
import { CTX, enroll, SCOPE, START, type Replica } from "./replica.ts";
import { held, offline, useWorld, write } from "./world.ts";

/* What a device sees once it has been removed: one clear answer, and nothing more sent. */

const BY_LOG =
  "This device was removed from the sync group. Nothing is sent or received any more; the memories already here stay. " +
  'To use it in the group again, run "facta recovery restore" with your recovery phrase.';
const BY_RELAY =
  "The relay refuses this device: it was probably removed from the sync group. Automatic sync has stopped; " +
  '"facta sync" tries again. The memories already here stay. To use it in the group again, run "facta recovery ' +
  'restore" with your recovery phrase.';
const UNKNOWN =
  'The relay does not know this device. If "facta join" was cut short, run "facta pair" on the other device and ' +
  '"facta join" here again. If "facta recovery restore" was cut short, run it again.';

const refusal = () => new TransportError("unauthorized", "made up refusal", 401);

const failureOf = async (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("a removed device", () => {
  const world = useWorld();

  async function removeItself(b: Replica): Promise<void> {
    b.clock.setWallMs(START + 1_000);
    const deps = { store: b.store, clock: b.clock, deviceId: b.deviceId, syncGroupId: b.syncGroupId() };
    const op = await buildTrustOp(deps, { type: "device-remove/v1", key: b.deviceId });
    await b.store.transact((tx) => applyOpsInTx(tx, [op]));
  }

  it("sends nothing once its own log shows the removal, and says so", async () => {
    const { b } = await world.pair();
    await removeItself(b);
    let requests = 0;
    const counting: Transport = {
      ...b.transport,
      pullHeaders: (since, limit) => ((requests += 1), b.transport.pullHeaders(since, limit)),
      pushHeaders: (headers) => ((requests += 1), b.transport.pushHeaders(headers)),
    };
    const sync = b.restart(counting);

    for (const call of [sync.push(), sync.pull(), sync.syncOnce()]) {
      const error = await failureOf(call);
      expect(error).toBeInstanceOf(DeviceRefusedError);
      expect((error as Error).message).toBe(BY_LOG);
    }
    expect(requests).toBe(0);
  });

  it("keeps syncing while a held header says that it is trusted again", async () => {
    const { a, b } = await world.pair();
    const c = await world.replica();
    await enroll(a, c);
    for (const on of [a, c]) await on.sync.syncOnce();
    a.clock.setWallMs(START + 1_000);
    c.clock.setWallMs(START + 2_000);
    // A removed C first, so C's removal of B does not count. But the body of A's removal is missing.
    await commitDeviceRemove(a, c);
    world.relay().failNext("putBody", offline());
    await expect(a.sync.push()).rejects.toThrow("made up outage");
    await commitDeviceRemove(c, b);
    await c.sync.push();

    await b.sync.pull();
    expect((await held(b)).map(([, why]) => why)).toEqual(["awaiting-body"]);
    await b.sync.syncOnce();
    await a.sync.push();
    b.clock.setWallMs(START + 3_600_000);
    await b.sync.pull();

    expect(await held(b)).toEqual([]);
    const { trust } = reduceGroup(await b.store.ops.groupOps(), b.crypto.group()!.recovery.signPublicKey);
    expect(trust.trusted).toContain(b.deviceId);
  });

  it("reads a 401 as a removal when the log shows it was added", async () => {
    const { b } = await world.pair();
    world.relay().failNext("pullHeaders", refusal());

    const error = await failureOf(b.sync.pull());

    expect(error).toBeInstanceOf(DeviceRefusedError);
    expect(error).toMatchObject({ kind: "unauthorized", message: BY_RELAY });
  });

  it("says the relay does not know a device whose log shows no add", async () => {
    const { b } = await world.pair();
    const stranger = await world.replica();
    await stranger.crypto.unwrapKey(
      b.crypto.currentEpochId()!,
      b.crypto.wrapKey(b.crypto.currentEpochId()!, stranger.crypto.device().kemPublicKey),
    );
    await stranger.crypto.adoptGroup(b.crypto.group()!, b.crypto.currentEpochId()!);
    world.relay().failNext("pullHeaders", refusal());

    await expect(stranger.sync.pull()).rejects.toMatchObject({ kind: "unauthorized", message: UNKNOWN });
  });

  it("leaves a 401 that a wrong clock explains as it is", async () => {
    const { b } = await world.pair();
    const skewed = new TransportError("unauthorized", "clock off", 401, undefined, undefined, undefined, true);
    world.relay().failNext("pullHeaders", skewed);

    expect(await failureOf(b.sync.pull())).toBe(skewed);
  });

  it("still remembers and recalls", async () => {
    const { b } = await world.pair();
    await removeItself(b);
    await write(b, "Kept after the removal");
    const found = await b.memory.recall(CTX, { query: "removal", currentScope: SCOPE });
    expect(found.memories.map((m) => m.text)).toContain("Kept after the removal");
  });
});
