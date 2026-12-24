import { acquireProcessLock, LockHeldError, type ProcessLock } from "../adapters/sqlite/process-lock.ts";
import { removeDevices } from "../app/device-remove.ts";
import { DeviceCommandError } from "../app/device-errors.ts";
import { JOIN_UNCHECKED_MESSAGE } from "../daemon/sync-errors.ts";
import { loadConfig } from "../home/config.ts";
import type { FactaPaths } from "../home/paths.ts";
import { DaemonConnectionError, type DaemonClient } from "../ipc/client.ts";
import { openDaemon } from "./daemon-probe.ts";
import { peekKeys, syncServiceFor, withSyncDeps } from "./wire.ts";

/*
 * The composition root of the device commands, beside `wire.ts`. A removal is the daemon's while one
 * runs, so that one process stamps and pushes; else this process holds the daemon's lock for it.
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
