import { describe, expect, it } from "vitest";
import { applyOpsInTx } from "../../src/app/apply-ops.ts";
import { clockBeforeUnsent } from "../../src/app/trust-stamp.ts";
import { buildTrustOp, type TrustOpDeps } from "../../src/app/trust-ops.ts";
import { compareHlc, decodeHlc } from "../../src/core/hlc.ts";
import type { Op, Structure } from "../../src/core/op/types.ts";
import { START, type Replica } from "./sync/replica.ts";
import { useWorld, write } from "./sync/world.ts";

const SETTING: Structure = { type: "device-remove/v1", key: "K".repeat(43) };

describe("clockBeforeUnsent", () => {
  const world = useWorld();

  const depsOf = (on: Replica) => ({ store: on.store, clock: on.clock, deviceId: on.deviceId });
  const later = (on: Replica, ms: number): void => on.clock.setWallMs(START + ms);
  const hlcOf = async (on: Replica, opId: string) => {
    const [entry] = (await on.store.sync.outbox(on.deviceId, 100)).filter((e) => e.opId === opId);
    return decodeHlc(entry!.op.hlc);
  };
  async function commit(on: Replica, deps: TrustOpDeps = { ...depsOf(on), syncGroupId: on.syncGroupId() }): Promise<Op> {
    const op = await buildTrustOp(deps, SETTING);
    await on.store.transact((tx) => applyOpsInTx(tx, [op]));
    return op;
  }

  it("is null when nothing waits to be sent: a normal stamp is fine", async () => {
    const { a } = await world.pair();
    expect(await clockBeforeUnsent(depsOf(a))).toBeNull();
  });

  it("stamps trust ops before the oldest unsent ordinary op, in rising order", async () => {
    const { a } = await world.pair();
    later(a, 5_000);
    const id = await write(a);
    later(a, 9_000);

    const stamp = await clockBeforeUnsent(depsOf(a));
    const deps = { ...depsOf(a), clock: stamp!, syncGroupId: a.syncGroupId() };
    const first = await commit(a, deps);
    const second = await commit(a, deps);

    const waiting = await hlcOf(a, id);
    expect(compareHlc(decodeHlc(first.hlc), decodeHlc(second.hlc))).toBe(-1);
    expect(compareHlc(decodeHlc(second.hlc), waiting)).toBe(-1);
    expect((await a.store.sync.outbox(a.deviceId, 10)).map((e) => e.opId)).toEqual([first.opId, second.opId, id]);
  });

  it("is null when the oldest unsent op is a trust op", async () => {
    const { a } = await world.pair();
    later(a, 5_000);
    await commit(a);
    await write(a);
    expect(await clockBeforeUnsent(depsOf(a))).toBeNull();
  });

  it("is null when a trust op already sorts after the oldest unsent op", async () => {
    const { a, b } = await world.pair();
    later(a, 1_000);
    const id = await write(a);
    later(b, 5_000);
    // Another device's trust op, newer than what waits here.
    const theirs = await buildTrustOp({ ...depsOf(b), syncGroupId: b.syncGroupId() }, SETTING);
    await a.store.transact((tx) => applyOpsInTx(tx, [theirs]));
    expect(id).toBeDefined();
    expect(await clockBeforeUnsent(depsOf(a))).toBeNull();
  });

  it("is null when the oldest unsent op follows one the relay has too closely", async () => {
    const { a } = await world.pair();
    await write(a, "Sent header, body still to go");
    const [first] = await a.store.sync.outbox(a.deviceId, 1);
    await a.store.transact((tx) => tx.sync.setPushState([first!.opId], "headers-pushed"));
    await write(a, "Same millisecond");
    expect(await clockBeforeUnsent(depsOf(a))).toBeNull();
  });
});
