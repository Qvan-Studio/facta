import { removeDevices, type Removal } from "../app/device-remove.ts";
import { markForksSeen } from "../app/seen-forks.ts";
import { markIgnoredSeen } from "../app/snapshot/status.ts";
import type { LogGate } from "../app/deps.ts";
import { CAUGHT_UP_AT, CAUGHT_UP_GROUP, isCaughtUp } from "../app/retention.ts";
import { createSyncService, type SyncLogEvent, type SyncService } from "../app/sync/index.ts";
import type { RegisterOptions } from "../app/sync/types.ts";
import { refusedByLog } from "../app/sync/refused.ts";
import { relayChange } from "../app/sync/relay-origin.ts";
import { readHeads, readSyncStatus, type LoopSnapshot, type StatusJson } from "../app/sync/status.ts";
import { commitDeviceAdd } from "../app/trust-ops.ts";
import type { Clock, Crypto, Store, Transport } from "../core/ports/index.ts";
import type { FactaConfig } from "../home/config.ts";
import type { MethodParams, SyncPreview, SyncRun } from "../ipc/methods.ts";
import type { Logger } from "./log.ts";
import {
  BAD_KEYS_MESSAGE,
  JOIN_UNCHECKED_MESSAGE,
  NO_KEYS_MESSAGE,
  NO_RELAY_MESSAGE,
  SyncUnavailableError,
} from "./sync-errors.ts";
import { checkingJoin, joinNotice, refuseCutShortJoin } from "./sync-join.ts";
import { refuseUnfinishedReset, resetNotice } from "./sync-reset.ts";
import { rotationNotice } from "./sync-rotation.ts";
import { createSyncLoop, type CycleResult, type RunKind, type SyncLoop } from "./sync-loop.ts";

/*
 * The daemon's side of sync: the settings from config.json, read again on every request and before
 * every cycle of the loop's own, the sync service for the configured relay, and that loop.
 */

/** Preview entries in one answer. */
const PREVIEW_LIMIT = 1000;

export interface DaemonSync {
  /** Starts the loop. `afterCommit` wakes the embed worker after pulled ops are applied. */
  start(afterCommit: () => void): void;
  stop(): Promise<void>;
  notifyLocalWrite(): void;
  /** `facta pair`'s DeviceAdd, stamped by this process's clock. */
  addDevice(device: MethodParams<"sync.addDevice">): Promise<string>;
  /** `facta device remove`: stamped and pushed here, never beside a cycle. */
  removeDevice(deviceId: string): Promise<Removal>;
  push(): Promise<SyncRun>;
  pull(dryRun: boolean): Promise<SyncPreview>;
  /** `resync`: take the best snapshot first. */
  run(resync?: boolean): Promise<SyncRun>;
  register(options?: RegisterOptions): Promise<"registered" | "already-registered">;
  status(): Promise<StatusJson>;
  /** The forks of a status answer that has reached its reader. */
  forksSeen(demotedIds: readonly string[]): Promise<void>;
  /** The same for its ops ignored after a resync. */
  ignoredSeen(opIds: readonly string[]): Promise<void>;
  /** The gate a prune, scheduled or not, asks before it deletes or expires. */
  openLogGate(): Promise<LogGate>;
}

export interface DaemonSyncDeps {
  readonly store: Store;
  /** Null when the key file cannot be read: local memory works, sync does not. */
  readonly crypto: Crypto | null;
  /** Tries the key file again while `crypto` is null: a failure at startup need not last. */
  readonly reopenKeys: () => Promise<Crypto | null>;
  readonly clock: Clock;
  readonly device: { readonly deviceId: string; readonly syncGroupId: string };
  readonly config: FactaConfig;
  readonly loadConfig: () => Promise<FactaConfig>;
  /** Puts back the sync mode a join paused, once its check has passed. */
  readonly endJoinPause: () => Promise<void>;
  /** A transport to the relay at this URL; called only once the device has sync keys. */
  readonly connect: (relayUrl: string, crypto: Crypto) => Transport;
  /** Ends requests in flight, so a stop does not wait for the relay. */
  readonly abort: () => void;
  readonly indexingBacklog: () => Promise<number>;
  readonly log: Logger;
}

type Settings = Pick<FactaConfig, "relay" | "sync">;

const settingsOf = ({ relay, sync }: FactaConfig): Settings => ({ relay, sync });

function logEvent(log: Logger, { event, opId, deviceId, why }: SyncLogEvent): void {
  const write = event === "rejected" || event === "push-conflict" ? log.warn : log.info;
  write(`sync: ${event}`, { opId, deviceId, why });
}

interface State {
  settings: Settings;
  crypto: Crypto | null;
  /** Reads config.json again; never rejects. */
  refresh: () => Promise<void>;
  /** `key` is the relay URL and the group id: the transport is bound to both. */
  service: { readonly key: string; readonly sync: SyncService } | null;
  afterCommit: () => void;
}

/** The service of the configured relay, made once per URL and group: `facta join` changes the group. */
function serviceFor(deps: DaemonSyncDeps, state: State): SyncService {
  const url = state.settings.relay?.url;
  if (url === undefined) throw new SyncUnavailableError(NO_RELAY_MESSAGE);
  const { store, clock, device } = deps;
  const { crypto } = state;
  if (crypto === null) throw new SyncUnavailableError(BAD_KEYS_MESSAGE);
  refuseCutShortJoin(crypto, state.settings.sync.pendingJoin);
  refuseUnfinishedReset(crypto);
  const group = crypto.group();
  if (group === null) throw new SyncUnavailableError(NO_KEYS_MESSAGE);
  const key = `${url} ${group.syncGroupId}`;
  if (state.service?.key !== key) {
    const sync = createSyncService({
      store,
      transport: deps.connect(url, crypto),
      relayOrigin: url,
      crypto,
      clock,
      localDeviceId: device.deviceId,
      currentSyncGroupId: () => crypto.group()?.syncGroupId ?? device.syncGroupId,
      afterCommit: () => state.afterCommit(),
      joinPending: () => state.settings.sync.pendingJoin !== undefined,
      log: (event) => logEvent(deps.log, event),
    });
    const checked = checkingJoin(sync, {
      store,
      crypto,
      deviceId: device.deviceId,
      pendingJoin: () => state.settings.sync.pendingJoin,
      endPause: async () => {
        await deps.endJoinPause();
        await state.refresh();
      },
    });
    state.service = { key, sync: checked };
  }
  return state.service.sync;
}

/** A wrong relay, or a removal in the log, is an error whether or not a cycle has run yet. */
async function loopState(
  { store, device }: DaemonSyncDeps,
  crypto: Crypto,
  relayUrl: string | undefined,
  loop: SyncLoop,
): Promise<LoopSnapshot> {
  const refused =
    relayUrl === undefined
      ? null
      : ((await relayChange(store, relayUrl)) ?? (await refusedByLog({ store, crypto, localDeviceId: device.deviceId })));
  return refused === null ? loop.state() : { ...loop.state(), state: "error", lastError: refused.message };
}

async function status(deps: DaemonSyncDeps, state: State, loop: SyncLoop): Promise<StatusJson> {
  const { store, clock, device, indexingBacklog } = deps;
  const { crypto } = state;
  if (crypto === null) throw new SyncUnavailableError(BAD_KEYS_MESSAGE);
  const { relay, sync } = state.settings;
  const read = await readSyncStatus({
    store,
    clock,
    crypto,
    indexingBacklog,
    localDeviceId: device.deviceId,
    relayUrl: relay?.url ?? null,
    mode: relay === null ? "off" : sync.mode,
    loop: await loopState(deps, crypto, relay?.url, loop),
  });
  const notice = resetNotice(crypto) ?? joinNotice(crypto, sync.pendingJoin) ?? (await rotationNotice(store, crypto));
  return { sync: notice === undefined ? read : { ...read, notice }, heads: await readHeads({ store, crypto }) };
}

/** Needs no relay: the DeviceAdd waits in the outbox like any other op. */
async function addDevice(deps: DaemonSyncDeps, state: State, { key, kemPublicKey, name }: MethodParams<"sync.addDevice">): Promise<string> {
  const { store, clock, device } = deps;
  const { crypto } = state;
  const syncGroupId = crypto?.group()?.syncGroupId;
  if (syncGroupId === undefined) throw new SyncUnavailableError(NO_KEYS_MESSAGE);
  const trust = { store, clock, deviceId: device.deviceId, syncGroupId };
  return commitDeviceAdd(trust, { type: "device-add/v1", key, kemPublicKey, name });
}

/** Under the loop's lock. Without a relay the removal waits in the outbox. */
function removeDevice(deps: DaemonSyncDeps, state: State, deviceId: string): Promise<Removal> {
  const { store, clock, device } = deps;
  const { crypto } = state;
  if (crypto === null) throw new SyncUnavailableError(BAD_KEYS_MESSAGE);
  const syncGroupId = crypto.group()?.syncGroupId;
  if (syncGroupId === undefined) throw new SyncUnavailableError(NO_KEYS_MESSAGE);
  const removal = {
    store,
    crypto,
    clock,
    deviceId: device.deviceId,
    syncGroupId,
    log: (event: SyncLogEvent) => logEvent(deps.log, event),
    sync: state.settings.relay === null ? null : serviceFor(deps, state),
  };
  return removeDevices(removal, [deviceId]);
}

/**
 * With a relay, a log that lacks another device's ops could expire or drop what is in use there. So
 * the gate is open only while this group's log was pulled up to its last page within the last 24
 * hours and no pull runs, and it stays shut once a pull has started after it was opened. While a
 * join waits for its check, the log is not yet one to clean on.
 */
function logGate({ clock }: DaemonSyncDeps, state: State, loop: SyncLoop): LogGate {
  const startedBefore = loop.pullsStarted();
  return (tx) => {
    if (state.settings.relay === null) return true;
    if (state.settings.sync.pendingJoin !== undefined) return false;
    if (loop.isPulling() || loop.pullsStarted() !== startedBefore) return false;
    const group = state.crypto?.group()?.syncGroupId;
    if (group === undefined) return false;
    const mark = { group: tx.sync.getValue(CAUGHT_UP_GROUP), at: tx.sync.getValue(CAUGHT_UP_AT) };
    return isCaughtUp(group, clock.wallMs(), mark);
  };
}

export function createDaemonSync(deps: DaemonSyncDeps): DaemonSync {
  const state: State = {
    settings: settingsOf(deps.config),
    crypto: deps.crypto,
    service: null,
    afterCommit: () => undefined,
    refresh: () => refresh(),
  };
  const loop = createSyncLoop({
    service: () => serviceFor(deps, state),
    refresh: () => refresh(),
    config: () => ({
      auto: state.settings.relay !== null && state.settings.sync.mode === "auto",
      intervalSeconds: state.settings.sync.intervalSeconds,
    }),
    timers: { set: (fn, ms) => setTimeout(fn, ms), clear: (handle) => clearTimeout(handle as NodeJS.Timeout) },
    random: Math.random,
    wallMs: () => deps.clock.wallMs(),
    log: deps.log,
  });

  /** Picks up a config.json edit; an invalid one fails the request and changes nothing. */
  async function reload(): Promise<void> {
    state.crypto ??= await deps.reopenKeys();
    const next = settingsOf(await deps.loadConfig());
    if (JSON.stringify(next) === JSON.stringify(state.settings)) return;
    state.settings = next;
    loop.reconfigure();
  }

  /** `reload`, where a bad file must not fail anything. */
  async function refresh(): Promise<void> {
    await reload().catch(() => deps.log.warn("config.json could not be read; keeping the earlier settings"));
  }

  async function ready(): Promise<void> {
    await reload();
    if (state.settings.relay === null) throw new SyncUnavailableError(NO_RELAY_MESSAGE);
  }
  const held = async (): Promise<number> => (await deps.store.sync.pending()).length;
  const runNow = async (kind: RunKind): Promise<SyncRun> => {
    await ready();
    const result: CycleResult = await loop.runNow(kind);
    return { ...result, held: await held() };
  };
  async function preview(): Promise<SyncPreview> {
    await ready();
    const { applied, held: waiting, rejected, preview: entries = [] } = await loop.preview();
    const listed = entries.slice(0, PREVIEW_LIMIT).map((entry) => ({ ...entry }));
    const previewOmitted = entries.length - listed.length;
    return { pushed: 0, pulled: applied, held: waiting, rejected, conflicts: 0, preview: listed, previewOmitted };
  }

  return {
    start(afterCommit) {
      state.afterCommit = afterCommit;
      loop.start();
    },
    async stop() {
      deps.abort();
      await loop.stop();
    },
    notifyLocalWrite: () => loop.notifyLocalWrite(),
    async openLogGate() {
      await refresh(); // a relay added to config.json since the last request counts
      return logGate(deps, state, loop);
    },
    addDevice: (added) => addDevice(deps, state, added),
    async removeDevice(deviceId) {
      await reload();
      // The log is not one to act on until the join has been checked against it.
      if (state.settings.sync.pendingJoin !== undefined) throw new SyncUnavailableError(JOIN_UNCHECKED_MESSAGE);
      return loop.exclusive(() => removeDevice(deps, state, deviceId));
    },
    push: () => runNow("push"),
    run: (resync) => runNow(resync === true ? "resync" : "sync"),
    pull: async (dryRun) => (dryRun ? preview() : runNow("pull")),
    async register(options) {
      await ready();
      return loop.register(options);
    },
    async status() {
      await refresh();
      return status(deps, state, loop);
    },
    forksSeen: (demotedIds) => markForksSeen(deps.store, demotedIds),
    ignoredSeen: (opIds) => markIgnoredSeen(deps.store, opIds),
  };
}
