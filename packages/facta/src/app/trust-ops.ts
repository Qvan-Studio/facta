import { isAheadOfLocal, latestHlc } from "../core/hlc.ts";
import { structureSchema } from "../core/op/schemas.ts";
import type { DeviceAddStructure, Op, Structure } from "../core/op/types.ts";
import { ClockAheadError, type Clock, type Store } from "../core/ports/index.ts";
import { applyOpsInTx } from "./apply-ops.ts";
import { buildOp } from "./build-op.ts";
import { WritesBlockedError } from "./errors.ts";

/* A device-trust op of this device, for pairing (#36) and device management (#37). */

export interface TrustOpDeps {
  readonly store: Store;
  readonly clock: Clock;
  readonly deviceId: string;
  readonly syncGroupId: string;
}

/**
 * Stamped after every op in the store, also ones another process (the daemon) wrote since this
 * clock was seeded: the relay takes a device's headers in rising hlc order only.
 */
export async function buildTrustOp(deps: TrustOpDeps, structure: Structure): Promise<Op> {
  const { store, clock, deviceId, syncGroupId } = deps;
  const latest = latestHlc(await store.ops.frontier());
  if (isAheadOfLocal(latest, clock.wallMs())) {
    throw new WritesBlockedError(new ClockAheadError(latest.wallMs - clock.wallMs()));
  }
  clock.observe(latest);
  return buildOp({ clock, device: { deviceId, syncGroupId } }, structure, null);
}

/**
 * Builds the DeviceAdd and commits it here, and returns its id. Run by whoever owns this
 * device's clock: the daemon when one runs, so its next op is stamped after this one.
 */
export async function commitDeviceAdd(deps: TrustOpDeps, structure: DeviceAddStructure): Promise<string> {
  // Checked before it becomes an op: a name or key that cannot be synced would stay in the log.
  structureSchema.parse(structure);
  const op = await buildTrustOp(deps, structure);
  await deps.store.transact((tx) => applyOpsInTx(tx, [op]));
  return op.opId;
}
