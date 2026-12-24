import { decodeHlc, hlcExceedsDriftCap, isAheadOfLocal, localSeed } from "../core/hlc.ts";
import type { DeviceResetSession } from "../core/ports/crypto.ts";
import { TransportError } from "../core/ports/index.ts";
import { commitSwap, requireSwappable } from "./device-reset-ops.ts";
import { DeviceCommandError } from "./device-errors.ts";
import { createSyncService, type SyncService } from "./sync/index.ts";
import { pushOnly } from "./sync/push.ts";
import { syncDepsFor, type SyncParts } from "./sync-parts.ts";

/*
 * `facta device reset` (docs/design.md, "Devices and keys"): a new device id, enrolled by the old
 * one, for a device that the drift cap stopped from writing. The caller holds the daemon lock. Every
 * step can be cut off: the next run reads where it was from the key file and the store.
 */

export interface ResetOptions {
  readonly force: boolean;
  /** The user agreed to what a reset means for a device that is in no group. */
  readonly localConfirmed: boolean;
  /** A wall time in words, for a message. */
  readonly time: (ms: number) => string;
}

export type ResetResult =
  | { readonly kind: "done"; readonly deviceId: string }
  | { readonly kind: "local-only"; readonly deviceId: string };

/** "resume": a reset was cut off. "local-only": no group, which the user has to agree to. */
export type ResetPlan = "resume" | "local-only" | "group";

const FINE = "The clock is fine, so there is nothing to reset. Use --force to get a new device identity anyway.";
const UNREGISTERED = 'Run "facta sync" first: this device\'s sync group is not on the relay yet.';
const NOT_CONFIRMED = "Nothing was changed.";
const REMOVED = 'Another device removed this one meanwhile. Run "facta recovery restore" to add it again.';

const why = (error: unknown): string => (error instanceof Error ? error.message : "unknown error");

const notKnownYet = (error: unknown): DeviceCommandError =>
  new DeviceCommandError(
    `This device has its new identity, but the relay does not know it yet: ${why(error)}. Run "facta device reset" again.`,
  );

/** Refuses, before anything is touched, a reset that must not run. */
export async function planReset(
  { store, crypto, clock }: Pick<SyncParts, "store" | "crypto" | "clock">,
  { force }: Pick<ResetOptions, "force">,
): Promise<ResetPlan> {
  const pending = crypto.pendingDeviceReset();
  pending?.discard();
  if (pending !== null) return "resume";
  const own = (await store.ops.frontier())[crypto.device().deviceId];
  const over = own !== undefined && hlcExceedsDriftCap(decodeHlc(own), clock.wallMs());
  if (!over && !force) throw new DeviceCommandError(FINE);
  if (crypto.group() === null) return "local-only";
  if (crypto.pendingBootstrap() !== null) throw new DeviceCommandError(UNREGISTERED);
  return "group";
}

/** The new id's clock: from the wall time, then after whatever it has written itself. */
async function restartClock({ store, crypto, clock }: SyncParts): Promise<void> {
  clock.reset(clock.wallMs());
  const seed = localSeed(await store.ops.frontier(), crypto.device().deviceId, clock.wallMs());
  if (!isAheadOfLocal(seed, clock.wallMs())) clock.observe(seed);
}

function serviceAs(parts: SyncParts, deviceId: string): SyncService {
  const syncGroupId = parts.crypto.group()?.syncGroupId ?? "";
  return createSyncService(syncDepsFor(parts, { deviceId, syncGroupId }));
}

/** Steps 1 and 2: everything the old id wrote is on the relay, or nothing is changed. */
async function sendAll(parts: SyncParts): Promise<void> {
  const { deviceId } = parts.crypto.device();
  const service = serviceAs(parts, deviceId);
  await service.pull().catch((error: unknown) => {
    throw new DeviceCommandError(`Nothing was changed. ${why(error)}`);
  });
  const unsent = (reason: string): DeviceCommandError =>
    new DeviceCommandError(`Some of this device's changes could not be sent, so nothing was changed: ${reason}`);
  await service.push().catch((error: unknown) => {
    throw unsent(why(error));
  });
  // A guard only: no push that returns is known to leave something behind.
  if ((await parts.store.sync.outboxCount(deviceId)) > 0) throw unsent("the relay has not taken them");
}

/** Steps 3 and 4: the key file has the new key, and the old one under `retiring`. */
async function changeKey(parts: SyncParts, time: ResetOptions["time"]): Promise<DeviceResetSession> {
  const session = parts.crypto.beginDeviceReset();
  try {
    await requireSwappable(parts, session, time);
    await session.commit();
    return session;
  } catch (error) {
    session.discard();
    throw error;
  }
}

const isRefusal = (error: unknown): boolean =>
  error instanceof TransportError && (error.kind === "forbidden" || (error.kind === "unauthorized" && error.clockOff !== true));

/**
 * Step 8. The request is signed by the old key, which the relay trusts and the new one it does not
 * yet. If the old key is refused, the relay may have the add already and only the old id was removed
 * since: then the new key's request is taken.
 */
async function enroll(parts: SyncParts, session: DeviceResetSession, opId: string): Promise<void> {
  const syncGroupId = parts.crypto.group()?.syncGroupId ?? "";
  const deviceId = session.next.deviceId;
  const connected = parts.connect(syncGroupId);
  const send = (transport: typeof connected) => pushOnly(syncDepsFor(parts, { deviceId, syncGroupId, transport }), opId);
  try {
    await send(connected.as(session.asOld));
  } catch (error) {
    if (!isRefusal(error)) throw notKnownYet(error);
    await send(connected).catch((again: unknown) => {
      throw isRefusal(again) ? new DeviceCommandError(REMOVED) : notKnownYet(again);
    });
  }
}

/** Steps 5 to 10, from a session whose key is written. */
async function finishReset(parts: SyncParts, session: DeviceResetSession): Promise<ResetResult> {
  const { deviceId } = session.next;
  await restartClock(parts);
  const opId = await commitSwap(parts, session);
  await enroll(parts, session, opId);
  await session.finish();
  await serviceAs(parts, deviceId)
    .syncOnce()
    .catch((error: unknown) => {
      throw new DeviceCommandError(
        `This device has its new identity, but the sync did not finish: ${why(error)}. Run "facta sync".`,
      );
    });
  return { kind: "done", deviceId };
}

/** A device in no group has nothing to tell anyone. */
async function resetAlone(parts: SyncParts): Promise<ResetResult> {
  const session = parts.crypto.beginDeviceReset();
  try {
    await session.commit();
    await session.finish();
    parts.clock.reset(parts.clock.wallMs());
    return { kind: "local-only", deviceId: session.next.deviceId };
  } finally {
    session.discard();
  }
}

export async function resetDevice(parts: SyncParts, opts: ResetOptions): Promise<ResetResult> {
  const plan = await planReset(parts, opts);
  if (plan === "local-only") {
    if (!opts.localConfirmed) throw new DeviceCommandError(NOT_CONFIRMED);
    return resetAlone(parts);
  }
  if (plan === "group") await sendAll(parts);
  const session = plan === "resume" ? parts.crypto.pendingDeviceReset() : await changeKey(parts, opts.time);
  if (session === null) throw new DeviceCommandError(NOT_CONFIRMED);
  try {
    return await finishReset(parts, session);
  } finally {
    session.discard();
  }
}
