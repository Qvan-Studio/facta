import { describe, expect, it } from "vitest";
import { applyOpsInTx } from "../../../src/app/apply-ops.ts";
import { DeviceRefusedError } from "../../../src/app/sync/refused.ts";
import { buildTrustOp } from "../../../src/app/trust-ops.ts";
import { TransportError, type Transport } from "../../../src/core/ports/index.ts";
import { CTX, SCOPE, START, type Replica } from "./replica.ts";
import { useWorld, write } from "./world.ts";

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
