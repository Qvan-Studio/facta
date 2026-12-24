import { createNobleCrypto } from "../adapters/crypto-noble/index.ts";
import { acquireProcessLock, LockHeldError, type ProcessLock } from "../adapters/sqlite/process-lock.ts";
import { removeDevices } from "../app/device-remove.ts";
import { planReset, resetDevice, type ResetOptions, type ResetPlan, type ResetResult } from "../app/device-reset.ts";
import { requireMember, rotateRecovery, type Rotation } from "../app/recovery-rotate.ts";
import { restoreGroup, type RestoreResult, type RestoreUi } from "../app/recovery-restore.ts";
import { pickPositions } from "../app/sync-identity.ts";
import type { SyncParts } from "../app/sync-parts.ts";
import { DeviceCommandError } from "../app/device-errors.ts";
import { JOIN_UNCHECKED_MESSAGE } from "../daemon/sync-errors.ts";
import { joinNotice } from "../daemon/sync-join.ts";
import { refuseUnfinishedReset } from "../daemon/sync-reset.ts";
import { loadConfig, saveRelayUrl } from "../home/config.ts";
import type { FactaPaths } from "../home/paths.ts";
import { DaemonConnectionError, type DaemonClient } from "../ipc/client.ts";
import { serviceDaemon } from "./daemon-control.ts";
import { openDaemon } from "./daemon-probe.ts";
import { LEFT_STOPPED, withExclusive, type DaemonControl } from "./exclusive.ts";
import { NO_RELAY } from "./pairing-exit.ts";
import { startInstalledService } from "./service-access.ts";
import { deviceNameFrom, httpTransportFor, peekKeys, syncServiceFor, withSyncDeps } from "./wire.ts";

/*
 * The composition root of the device commands, beside `wire.ts`. A removal is the daemon's while one
 * runs, so that one process stamps and pushes; else this process holds the daemon's lock for it. A
 * reset changes keys, so it always holds the lock, and stops a running daemon to get it.
 */

const LOST =
  'The connection to the daemon was lost: the device may have been removed. "facta device list" shows whether it was.';

async function throughDaemon(client: DaemonClient, deviceId: string): Promise<{ readonly notSent: string | null }> {
  try {
    return await client.call("sync.removeDevice", { deviceId });
  } catch (error) {
    // An error the daemon answered with says what happened; a lost connection says neither.
    if (!(error instanceof DaemonConnectionError)) throw error;
    throw new DeviceCommandError(LOST);
  } finally {
    client.close();
  }
}

function daemonLock(paths: FactaPaths): ProcessLock {
  try {
    return acquireProcessLock(paths.lock);
  } catch (error) {
    if (!(error instanceof LockHeldError)) throw error;
    throw new DeviceCommandError("The Facta daemon is starting. Try again.");
  }
}

async function inProcess(paths: FactaPaths, deviceId: string): Promise<{ readonly notSent: string | null }> {
  if (peekKeys(paths.home) === null) throw new DeviceCommandError("This device has no sync group yet.");
  const { relay, sync } = await loadConfig(paths);
  if (sync.pendingJoin !== undefined) throw new DeviceCommandError(JOIN_UNCHECKED_MESSAGE);
  return withSyncDeps(paths, async (deps) => {
    const { crypto, store, clock, device } = deps;
    const removal = {
      crypto,
      store,
      clock,
      deviceId: device.deviceId,
      syncGroupId: crypto.group()?.syncGroupId ?? device.syncGroupId,
      log: () => undefined,
      sync: relay === null ? null : syncServiceFor(paths, relay.url, deps),
    };
    const { notSent } = await removeDevices(removal, [deviceId]);
    return { notSent };
  });
}

export async function removeDeviceAt(paths: FactaPaths, deviceId: string): Promise<{ readonly notSent: string | null }> {
  const client = await openDaemon(paths);
  if (client !== null) return throughDaemon(client, deviceId);
  const lock = daemonLock(paths);
  try {
    return await inProcess(paths, deviceId);
  } finally {
    lock.release();
  }
}

/** The daemon of this home: its lock, a stop over the socket and a start of its service. */
export const daemonControl = (paths: FactaPaths): DaemonControl => ({
  lock() {
    try {
      return acquireProcessLock(paths.lock);
    } catch (error) {
      if (!(error instanceof LockHeldError)) throw error;
      return null;
    }
  },
  async stop(timeoutMs) {
    const daemon = serviceDaemon(paths);
    const running = await daemon.answers();
    await daemon.shutdownAndWait(timeoutMs);
    return running;
  },
  start: () => startInstalledService(paths),
});

/** How a command that holds the daemon lock reaches the daemon and speaks about it. */
export interface Exclusive {
  /** Tests pass one whose `start` reaches no service manager. */
  readonly control?: DaemonControl | undefined;
  readonly say: (line: string) => void;
}

const exclusively = <T>(paths: FactaPaths, { control = daemonControl(paths), say }: Exclusive, run: () => Promise<T>) =>
  withExclusive(control, run, () => say(LEFT_STOPPED));

interface Opened {
  readonly parts: SyncParts;
  readonly pendingJoin: Parameters<typeof joinNotice>[1];
}

/** The adapters of a command that changes keys: every transport is made for the key file as it then is. */
async function withParts<T>(paths: FactaPaths, relayUrl: string | null, run: (opened: Opened) => Promise<T>): Promise<T> {
  if (peekKeys(paths.home) === null) throw new DeviceCommandError('run "facta init" on this device first');
  const config = await loadConfig(paths);
  const url = relayUrl ?? config.relay?.url ?? "";
  return withSyncDeps(paths, ({ crypto, store, clock }) => {
    const connect = (syncGroupId: string) => {
      const device = { deviceId: crypto.device().deviceId, syncGroupId };
      return httpTransportFor(url, syncGroupId, { crypto, store, clock, device });
    };
    const parts = { relayUrl: url, store, crypto, clock, connect, log: () => undefined };
    return run({ parts, pendingJoin: config.sync.pendingJoin });
  });
}

/** What a reset would do here; throws what must be said before anything is stopped or asked. */
async function checkReset({ parts, pendingJoin }: Opened, force: boolean): Promise<ResetPlan> {
  const notice = joinNotice(parts.crypto, pendingJoin);
  if (notice !== undefined) throw new DeviceCommandError(notice);
  const plan = await planReset(parts, { force });
  const alone = plan === "local-only" || plan === "finish-local";
  if (!alone && parts.relayUrl === "") throw new DeviceCommandError(NO_RELAY);
  return plan;
}

export const planResetAt = (paths: FactaPaths, force: boolean): Promise<ResetPlan> =>
  withParts(paths, null, (opened) => checkReset(opened, force));

export const resetDeviceAt = (paths: FactaPaths, opts: ResetOptions, how: Exclusive): Promise<ResetResult> =>
  exclusively(paths, how, () =>
    withParts(paths, null, async (opened) => {
      await checkReset(opened, opts.force);
      return resetDevice(opened.parts, opts);
    }),
  );

export const isValidPhraseAt = (paths: FactaPaths): ((phrase: string) => boolean) =>
  createNobleCrypto({ factaHome: paths.home }).recovery.isValidPhrase;

function refuseJoin({ parts, pendingJoin }: Opened): void {
  const notice = joinNotice(parts.crypto, pendingJoin);
  if (notice !== undefined) throw new DeviceCommandError(notice);
}

export const planRestoreAt = (paths: FactaPaths, relayUrl: string): Promise<void> =>
  withParts(paths, relayUrl, async (opened) => refuseJoin(opened));

export interface RestoreRequest {
  readonly relayUrl: string;
  readonly group: string | null;
  readonly phrase: string;
  readonly deviceName: string;
}

export const restoreAt = (paths: FactaPaths, request: RestoreRequest, ui: RestoreUi, how: Exclusive): Promise<RestoreResult> =>
  exclusively(paths, how, () =>
    withParts(paths, request.relayUrl, async (opened) => {
      refuseJoin(opened);
      const session = opened.parts.crypto.recovery.open(request.phrase);
      try {
        const deps = { ...opened.parts, saveRelay: (url: string) => saveRelayUrl(paths, url) };
        const input = { session, group: request.group, deviceName: deviceNameFrom(request.deviceName) };
        return await restoreGroup(deps, ui, input);
      } finally {
        session.dispose();
      }
    }),
  );

/** What a rotation needs here; throws what must be said before a phrase is shown. */
async function checkRotation(opened: Opened): Promise<void> {
  refuseJoin(opened);
  refuseUnfinishedReset(opened.parts.crypto);
  if (opened.parts.relayUrl === "") throw new DeviceCommandError(NO_RELAY);
  await requireMember(opened.parts);
}

/** A new phrase, not yet in force, and the words of it to ask back. */
export const draftRotationAt = (paths: FactaPaths): Promise<{ phrase: string; confirmPositions: readonly number[] }> =>
  withParts(paths, null, async (opened) => {
    await checkRotation(opened);
    const { crypto, clock } = opened.parts;
    return { phrase: crypto.recovery.generatePhrase(), confirmPositions: pickPositions(clock) };
  });

export const rotateAt = (paths: FactaPaths, phrase: string, how: Exclusive): Promise<Rotation> =>
  exclusively(paths, how, () =>
    withParts(paths, null, async (opened) => {
      await checkRotation(opened);
      const session = opened.parts.crypto.recovery.open(phrase);
      try {
        return await rotateRecovery(opened.parts, session);
      } finally {
        session.dispose();
      }
    }),
  );
