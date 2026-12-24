import { applyOpsInTx } from "../../src/app/apply-ops.ts";
import { buildTrustOp } from "../../src/app/trust-ops.ts";
import type { Replica } from "./sync/replica.ts";

/* A DeviceRemove with no KeyEpoch: what an older client or a cut-off command leaves. */

export async function commitDeviceRemove(on: Replica, gone: Replica): Promise<void> {
  const deps = { store: on.store, clock: on.clock, deviceId: on.deviceId, syncGroupId: on.syncGroupId() };
  const op = await buildTrustOp(deps, { type: "device-remove/v1", key: gone.deviceId });
  await on.store.transact((tx) => applyOpsInTx(tx, [op]));
}
