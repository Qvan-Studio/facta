import { TransportError } from "../../core/ports/index.ts";
import { opSigner, type Op } from "../../core/op/types.ts";
import { reduceGroup } from "../../core/reduce/reduce-group.ts";
import { pendingChanges } from "../trust-ops.ts";
import type { SyncDeps } from "./types.ts";

/*
 * What a removed device sees (docs/design.md, "Devices and keys"). Its own log can show the
 * removal, but the relay usually says it first, with a 401 and nothing else.
 */

const RESTORE = 'To use it in the group again, run "facta recovery restore" with your recovery phrase.';
const BY_LOG =
  "This device was removed from the sync group. Nothing is sent or received any more; the memories already here stay. " +
  RESTORE;
const BY_RELAY =
  "The relay refuses this device: it was probably removed from the sync group. Automatic sync has stopped; " +
  `"facta sync" tries again. The memories already here stay. ${RESTORE}`;
const UNKNOWN =
  'The relay does not know this device. If "facta join" was cut short, run "facta pair" on the other device and ' +
  '"facta join" here again. If "facta recovery restore" was cut short, run it again.';

/** The relay does not accept this device's key. A TransportError of kind "unauthorized", so its text is shown. */
export class DeviceRefusedError extends TransportError {
  constructor(message: string) {
    super("unauthorized", message);
    this.name = "DeviceRefusedError";
  }
}

type Deps = Pick<SyncDeps, "store" | "crypto" | "localDeviceId">;

interface Standing {
  /** The log has an accepted DeviceAdd of this device. */
  readonly added: boolean;
  /** The log cannot judge yet: a held header, or an add by a signer it does not know, may undo the removal. */
  readonly returning: boolean;
  readonly trusted: boolean;
}

/** Null while there is no registered group to stand in. */
async function standing({ store, crypto, localDeviceId }: Deps): Promise<Standing | null> {
  const group = crypto.group();
  if (group === null || crypto.pendingBootstrap() !== null) return null;
  const ops = await store.ops.groupOps();
  const { trust } = reduceGroup(ops, group.recovery.signPublicKey);
  const ignored = new Set(trust.ignored);
  const isAdd = ({ structure }: Op): boolean => structure.type === "device-add/v1" && structure.key === localDeviceId;
  const added = ops.some((op) => isAdd(op) && !ignored.has(op.opId));
  const removedAt = ops.findLastIndex(
    ({ opId, structure }) =>
      structure.type === "device-remove/v1" && structure.key === localDeviceId && !ignored.has(opId),
  );
  // Added again, by a key whose RecoveryRotate has not arrived: only a pull can tell (`ops` is in order).
  const known = new Set(trust.knownSigners);
  const addedAgain = removedAt !== -1 && ops.slice(removedAt + 1).some((op) => isAdd(op) && !known.has(opSigner(op)));
  // A held header may say it is trusted again (a removal of its remover, say): a pull gets the body.
  const { coming } = await pendingChanges(store, ops, group.recovery.signPublicKey);
  const returning = addedAgain || coming.has(localDeviceId);
  return { added, returning, trusted: trust.trusted.includes(localDeviceId) };
}

/** Non-null when this device's own log shows that it was removed. */
export async function refusedByLog(deps: Deps): Promise<DeviceRefusedError | null> {
  const found = await standing(deps);
  const removed = found !== null && found.added && !found.trusted && !found.returning;
  return removed ? new DeviceRefusedError(BY_LOG) : null;
}

/** Turns a 401 without `clockOff` into a DeviceRefusedError; returns anything else unchanged. */
export async function asRefusal(deps: Deps, error: unknown): Promise<unknown> {
  if (!(error instanceof TransportError) || error.kind !== "unauthorized" || error.clockOff === true) return error;
  if (error instanceof DeviceRefusedError) return error;
  const found = await standing(deps);
  if (found === null) return error;
  return new DeviceRefusedError(found.added ? BY_RELAY : UNKNOWN);
}
