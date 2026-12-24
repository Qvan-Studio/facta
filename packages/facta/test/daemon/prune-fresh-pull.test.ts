import { describe, expect, it } from "vitest";
import { createFakeEmbedder } from "../../src/adapters/embedder-fake/fake-embedder.ts";
import { prune } from "../../src/app/index.ts";
import { createRetentionService } from "../../src/app/retention.ts";
import { createSyncService } from "../../src/app/sync/index.ts";
import type { Store, Transport } from "../../src/core/ports/index.ts";
import { createDaemonSync, type DaemonSync } from "../../src/daemon/sync.ts";
import { FactaConfigSchema, type FactaConfig } from "../../src/home/config.ts";
import {
  contentOnRelay, converge, deleted, passDays, remember, revise, setHistory, useDevices, versionTexts, type Device,
} from "../app/retention/support.ts";
import { CTX, RELAY } from "../app/sync/replica.ts";
import { offline } from "../app/sync/world.ts";

/*
 * With a relay, cleaning also needs a complete pull that finished within the last 24 hours: a
 * device that is offline, or whose pulls fail at once, still holds the mark of its last good one.
 */

const HOUR_MS = 3_600_000;
const silent = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const config: FactaConfig = { ...FactaConfigSchema.parse({}), relay: { url: RELAY }, sync: { mode: "manual", intervalSeconds: 30 } };

const daemonFor = (on: Device, transport: Transport = on.transport): DaemonSync =>
  createDaemonSync({
    store: on.store,
    crypto: on.crypto,
    endJoinPause: async () => undefined,
    reopenKeys: async () => on.crypto,
    clock: on.clock,
    device: { deviceId: on.deviceId, syncGroupId: on.syncGroupId() },
    config,
    loadConfig: async () => config,
    connect: () => transport,
    abort: () => undefined,
    indexingBacklog: async () => 0,
    log: silent,
  });

const mayClean = async (on: Device, daemon: DaemonSync) => on.store.transact(await daemon.openLogGate());
const waits = async (daemon: DaemonSync) => (await daemon.status()).sync.retention.pruneWaitsForPull;
const down = (on: Device): Transport => ({ ...on.transport, pullHeaders: () => Promise.reject(offline()) });

const appDeps = (on: Device, daemon: DaemonSync) => ({
  store: on.store,
  embedder: createFakeEmbedder(),
  clock: on.clock,
  device: { deviceId: on.deviceId, syncGroupId: on.syncGroupId() },
  logGate: () => daemon.openLogGate(),
});

describe("how recent the last complete pull must be", () => {
  const devices = useDevices();

  it("cleans for 24 hours after a complete pull and no longer, and says that it waits", async () => {
    const { b } = await devices.pair();
    const daemon = daemonFor(b);
    await daemon.pull(false);
    b.clock.advance(24 * HOUR_MS);
    expect([await mayClean(b, daemon), await waits(daemon)]).toEqual([true, false]);
    b.clock.advance(1);
    expect([await mayClean(b, daemon), await waits(daemon)]).toEqual([false, true]);
    await daemon.pull(false);
    expect([await mayClean(b, daemon), await waits(daemon)]).toEqual([true, false]);
  });

  it("does not clean after the clock was set back, until a pull has run at the new time", async () => {
    const { b } = await devices.pair();
    const daemon = daemonFor(b);
    await daemon.pull(false);
    b.clock.advance(-60_000);
    expect([await mayClean(b, daemon), await waits(daemon)]).toEqual([false, true]);
    await daemon.pull(false);
    expect(await mayClean(b, daemon)).toBe(true);
  });

  it("expires and drops nothing on a device whose pulls have failed for a day", async () => {
    const { b } = await devices.pair();
    const id = await remember(b, "Use pnpm in this repo");
    const daemon = daemonFor(b, down(b));
    await daemonFor(b).pull(false);
    passDays(181, b);
    await expect(daemon.pull(false)).rejects.toThrow("made up outage");
    expect((await prune(appDeps(b, daemon), CTX)).expired).toEqual([]);
    expect(await waits(daemon)).toBe(true);

    // The same once it has expired elsewhere: the 90-day drop waits too.
    await b.memory.prune(CTX);
    passDays(91, b);
    const logGate = () => daemon.openLogGate();
    const sweeper = createRetentionService({ store: b.store, transport: null, clock: b.clock, logGate, log: () => undefined });
    expect((await sweeper.sweepExpired()).contentDropped).toBe(0);
    expect(await versionTexts(b, id)).toEqual(["Use pnpm in this repo"]);
  });

  it("trims nothing on an offline device", async () => {
    const { a, b } = await devices.pair();
    const first = await remember(a, "Use pnpm 8", "manual");
    await revise(a, first, "Use pnpm 9");
    await setHistory(a, "trim");
    await converge(a, b);
    const daemon = daemonFor(b);
    await daemon.pull(false);
    passDays(91, b);
    expect((await prune(appDeps(b, daemon), CTX)).trimmed).toEqual([]);
    await daemon.pull(false);
    expect((await prune(appDeps(b, daemon), CTX)).trimmed).toEqual([first]);
  });

  /* A cycle deletes only right after its own pull, so the age can exceed a day there only if the
     machine slept in between. The mark is aged under the service to stand for that. */
  it("sends no Expire-only delete when the last complete pull has aged", async () => {
    const { a } = await devices.pair();
    const id = await remember(a, "Use pnpm in this repo");
    await a.sync.syncOnce();
    passDays(181, a);
    await a.memory.prune(CTX);
    passDays(91, a);
    await createRetentionService({ store: a.store, transport: null, clock: a.clock, log: () => undefined }).sweepExpired();
    const aged: Store = {
      ...a.store,
      sync: {
        ...a.store.sync,
        getValue: async (key) =>
          key === "caughtUpAt" ? String(a.clock.wallMs() - 25 * HOUR_MS) : a.store.sync.getValue(key),
      },
    };
    await createSyncService({ ...a.deps(), store: aged }).syncOnce();
    expect([deleted(a), await contentOnRelay(a, id)]).toEqual([[], "ok"]);
    await a.sync.syncOnce();
    expect([deleted(a), await contentOnRelay(a, id)]).toEqual([[id], "gone"]);
  });
});
