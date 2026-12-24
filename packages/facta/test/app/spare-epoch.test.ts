import { describe, expect, it } from "vitest";
import { applyOpsInTx } from "../../src/app/apply-ops.ts";
import { settleRefusal } from "../../src/app/sync/push-refused.ts";
import { buildTrustOp } from "../../src/app/trust-ops.ts";
import type { Structure } from "../../src/core/op/types.ts";
import { TransportError } from "../../src/core/ports/index.ts";
import { testDeviceId } from "../support/ops.ts";
import { useWorld } from "./sync/world.ts";
import type { Replica } from "./sync/replica.ts";

/* Which waiting KeyEpochs a full group may do without, when a removal waits behind them. */

describe("a KeyEpoch a full group refused", () => {
  const world = useWorld();

  async function commit(on: Replica, structure: Structure): Promise<void> {
    const deps = { store: on.store, clock: on.clock, deviceId: on.deviceId, syncGroupId: on.syncGroupId() };
    const op = await buildTrustOp(deps, structure);
    await on.store.transact((tx) => applyOpsInTx(tx, [op]));
  }

  async function refused(rotating: boolean) {
    const { a, b } = await world.pair();
    const epochId = await a.crypto.createEpoch();
    const wrapped = a.crypto.wrapKey(epochId, a.crypto.device().kemPublicKey);
    await commit(a, { type: "key-epoch/v1", epochId, wrappedKeys: [{ recipient: a.deviceId, wrapped }] });
    if (rotating) {
      const signPublicKey = testDeviceId("new-recovery");
      await commit(a, { type: "recovery-rotate/v1", signPublicKey, kemPublicKey: a.crypto.device().kemPublicKey });
    }
    await commit(a, { type: "device-remove/v1", key: b.deviceId });
    const request = await a.store.sync.outbox(a.deviceId, 10);
    const settled = await settleRefusal(a.deps(), request, new TransportError("over-quota", "made up"));
    return { settled, waiting: await a.store.sync.outboxCount(a.deviceId) };
  }

  it("goes when it is a re-key's own and a removal waits", async () => {
    expect(await refused(false)).toEqual({ settled: { kind: "dropped", rejected: 0 }, waiting: 1 });
  });

  it("stays when the request holds a RecoveryRotate", async () => {
    expect(await refused(true)).toEqual({ settled: null, waiting: 3 });
  });
});
