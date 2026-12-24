import { describe, expect, it } from "vitest";
import { createFakeEmbedder } from "../../src/adapters/embedder-fake/fake-embedder.ts";
import { prune } from "../../src/app/index.ts";
import { createRetentionService } from "../../src/app/retention.ts";
import type { Transport } from "../../src/core/ports/index.ts";
import { createPruneSchedule } from "../../src/daemon/prune-schedule.ts";
import { createDaemonSync, type DaemonSync } from "../../src/daemon/sync.ts";
import { FactaConfigSchema, type FactaConfig } from "../../src/home/config.ts";
import {
  contentOnRelay, converge, passDays, recalled, remember, revise, setHistory, useDevices, versionTexts, type Device,
} from "../app/retention/support.ts";
import { CTX, enroll, RELAY } from "../app/sync/replica.ts";
import { offline } from "../app/sync/world.ts";

/* The daemon's prune, scheduled or by hand, on a log that is only half pulled. */

const silent = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const config: FactaConfig = {
  ...FactaConfigSchema.parse({}),
  relay: { url: RELAY },
  sync: { mode: "manual", intervalSeconds: 30 },
};
const TEXT = "Use pnpm in this repo";

const daemonFor = (on: Device, transport: Transport): DaemonSync =>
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

const appDeps = (on: Device, daemon: DaemonSync) => ({
  store: on.store,
  embedder: createFakeEmbedder(),
  clock: on.clock,
  device: { deviceId: on.deviceId, syncGroupId: on.syncGroupId() },
  logGate: () => daemon.openLogGate(),
});

/** One run of the schedule, wired as daemon/wire.ts does it. */
async function scheduledRun(on: Device, daemon: DaemonSync): Promise<void> {
  let fire: (() => void) | undefined;
  const logGate = () => daemon.openLogGate();
  const schedule = createPruneSchedule({
    prune: () => prune(appDeps(on, daemon), { agent: "daemon" }),
    retention: createRetentionService({ store: on.store, transport: null, clock: on.clock, logGate, log: () => undefined }),
    logGate,
    syncLoop: { notifyLocalWrite: () => undefined },
    store: on.store,
    timers: { set: (fn) => void (fire ??= fn), clear: () => undefined },
    random: () => 0,
    wallMs: () => on.clock.wallMs(),
    log: silent,
  });
  schedule.start();
  fire?.();
  await schedule.stop();
}

/** While `state.cut`, the log ends after the header `lastId` and then the network drops. */
const cutAfter = (inner: Transport, lastId: string, state: { cut: boolean }): Transport => ({
  ...inner,
  pullHeaders: async (since, limit) => {
    if (!state.cut) return inner.pullHeaders(since, limit);
    const page = await inner.pullHeaders(since, 1000);
    const at = page.headers.findIndex((h) => h.opId === lastId);
    if (at < 0) throw offline();
    return { headers: page.headers.slice(0, at + 1), more: true };
  },
});

const lastPrune = (on: Device) => on.store.sync.getValue("lastPruneAt");
const waits = async (daemon: DaemonSync) => (await daemon.status()).sync.retention.pruneWaitsForPull;

describe("prune on a half-pulled log", () => {
  const devices = useDevices();

  /**
   * A expired a memory 181 days in and pinned it 5 days later. `expire`: that Expire's op id.
   * With `bStaysAway`, B has pulled neither.
   */
  async function expiredThenPinned({ bStaysAway = false } = {}) {
    const { a, b } = await devices.pair();
    const id = await remember(a, TEXT);
    await converge(a, b);
    passDays(181, a, b);
    await a.memory.prune(CTX);
    if (bStaysAway) await a.sync.syncOnce();
    else await converge(a, b);
    const expire = (await a.store.ops.forComponent(id)).find((o) => o.structure.type === "expire/v1")!.opId;
    passDays(5, a, b);
    await a.memory.pin(CTX, { id, value: true });
    await a.sync.syncOnce();
    passDays(100, a, b);
    return { a, b, id, expire };
  }

  async function newDevice(host: Device): Promise<Device> {
    const c = await devices.device();
    passDays(286, c);
    await enroll(host, c);
    return c;
  }

  async function expectIntact(on: Device, daemon: DaemonSync, id: string): Promise<void> {
    await daemon.run();
    expect(await versionTexts(on, id)).toEqual([TEXT]);
    expect(await recalled(on, "pnpm")).toEqual([TEXT]);
  }

  it("waits on a new device whose first pull was cut, says so, and runs once caught up", async () => {
    const { a, id, expire } = await expiredThenPinned();
    const c = await newDevice(a);
    const state = { cut: true };
    const daemon = daemonFor(c, cutAfter(c.transport, expire, state));
    await expect(daemon.pull(false)).rejects.toThrow("made up outage");
    await scheduledRun(c, daemon);
    expect([await versionTexts(c, id), await lastPrune(c), await waits(daemon)]).toEqual([[TEXT], undefined, true]);
    state.cut = false;
    await expectIntact(c, daemon, id);
    expect(await waits(daemon)).toBe(false);
    await scheduledRun(c, daemon);
    expect(await lastPrune(c)).toBeDefined();
  });

  it("waits on a device that was caught up before and whose catch-up was cut", async () => {
    const { a, b, id, expire } = await expiredThenPinned({ bStaysAway: true });
    const state = { cut: true };
    const daemon = daemonFor(b, cutAfter(b.transport, expire, state));
    await expect(daemon.pull(false)).rejects.toThrow("made up outage");
    await scheduledRun(b, daemon);
    expect([await versionTexts(b, id), await waits(daemon)]).toEqual([[TEXT], true]);
    state.cut = false;
    await expectIntact(b, daemon, id);
  });

  it("waits when a catch-up is cut within a day of the last complete pull", async () => {
    const { a, b } = await devices.pair();
    const id = await remember(a, TEXT);
    await converge(a, b);
    passDays(181, a, b);
    await a.memory.prune(CTX);
    await converge(a, b);
    passDays(91, a, b);
    await b.sync.pull(); // recent, so only the cut catch-up below can shut the gate
    const filler = await remember(a, "Release notes live in the changelog");
    await a.memory.pin(CTX, { id, value: true });
    await a.sync.push();
    const daemon = daemonFor(b, cutAfter(b.transport, filler, { cut: true }));
    await expect(daemon.pull(false)).rejects.toThrow("made up outage");
    await scheduledRun(b, daemon);
    expect([await versionTexts(b, id), await waits(daemon)]).toEqual([[TEXT], true]);
  });

  it("does not run while a pull is going on, also between two of its pages", async () => {
    const { a, id, expire } = await expiredThenPinned();
    const c = await newDevice(a);
    let pages = 0;
    const paged: Transport = {
      ...c.transport,
      pullHeaders: async (since, limit) => {
        if ((pages += 1) === 2) await scheduledRun(c, daemon);
        if (pages > 1) return c.transport.pullHeaders(since, limit);
        const all = await c.transport.pullHeaders(since, 1000);
        const at = all.headers.findIndex((h) => h.opId === expire);
        return { headers: all.headers.slice(0, at + 1), more: true };
      },
    };
    const daemon = daemonFor(c, paged);
    await daemon.pull(false);
    expect([await versionTexts(c, id), await lastPrune(c)]).toEqual([[TEXT], undefined]);
  });

  it("closes a gate that was opened before a pull, even once that pull is over", async () => {
    const { b } = await devices.pair();
    const daemon = daemonFor(b, b.transport);
    await daemon.pull(false);
    const gate = await daemon.openLogGate();
    expect(await b.store.transact(gate)).toBe(true);
    await daemon.pull(false);
    expect(await b.store.transact(gate)).toBe(false);
    expect(await b.store.transact(await daemon.openLogGate())).toBe(true);
  });

  it("does not sweep or prune by hand until the first full pull", async () => {
    const { b } = await devices.pair();
    const id = await remember(b, TEXT);
    await b.store.transact((tx) => tx.sync.setValue("caughtUpGroup", "")); // as if a pull was cut
    const daemon = daemonFor(b, b.transport);
    passDays(181, b);
    expect((await prune(appDeps(b, daemon), CTX)).expired).toEqual([]);
    await daemon.pull(false);
    expect((await prune(appDeps(b, daemon), CTX)).expired).toEqual([id]);
  });

  it("does not trim by a setting a later page replaces", async () => {
    const { a, b } = await devices.pair();
    const first = await remember(a, "Use pnpm 8", "manual");
    await revise(a, first, "Use pnpm 9");
    await setHistory(a, "trim");
    const trim = (await a.store.ops.groupOps()).find((o) => o.structure.type === "group-setting/v1")!.opId;
    passDays(1, a, b);
    await setHistory(a, "keep");
    await converge(a, b);
    passDays(100, a, b);
    const c = await devices.device();
    passDays(101, c);
    await enroll(a, c);
    const state = { cut: true };
    const daemon = daemonFor(c, cutAfter(c.transport, trim, state));
    await expect(daemon.pull(false)).rejects.toThrow("made up outage");
    await scheduledRun(c, daemon);
    expect((await prune(appDeps(c, daemon), CTX)).trimmed).toEqual([]);
    state.cut = false;
    await daemon.run();
    await converge(a, b);
    expect(await versionTexts(a, first)).toEqual(["Use pnpm 8", "Use pnpm 9"]);
    expect(await contentOnRelay(a, first)).toBe("ok");
  });

  it("does not trim while a later setting may be among the held ops", async () => {
    const { a, b } = await devices.pair();
    const first = await remember(a, "Use pnpm 8", "manual");
    await revise(a, first, "Use pnpm 9");
    await setHistory(a, "trim");
    await converge(a, b);
    passDays(1, a, b);
    await setHistory(a, "keep");
    const keep = (await a.store.ops.groupOps()).at(-1)!.opId;
    await a.sync.push();
    passDays(100, a, b);
    const blind: Transport = {
      ...b.transport,
      getBody: (opId, part) => (opId === keep ? Promise.resolve({ kind: "missing" }) : b.transport.getBody(opId, part)),
    };
    const daemon = daemonFor(b, blind);
    await daemon.pull(false);
    expect((await b.store.sync.pending()).map((p) => p.opId)).toEqual([keep]);
    expect(await waits(daemon)).toBe(false);
    expect((await prune(appDeps(b, daemon), CTX)).trimmed).toEqual([]);
  });

  it("deletes no expired content on the relay after a pull that stopped short", async () => {
    const { a, b } = await devices.pair();
    const id = await remember(a, TEXT);
    await converge(a, b);
    passDays(181, a, b);
    await a.memory.prune(CTX);
    await a.sync.syncOnce();
    passDays(91, a, b);
    await createRetentionService({ store: a.store, transport: null, clock: a.clock, log: () => undefined }).sweepExpired();
    const stuck: Transport = { ...a.transport, pullHeaders: async () => ({ headers: [], more: true }) };
    // A recent mark: the age alone must not be what holds the delete back here.
    await a.store.transact((tx) => tx.sync.setValue("caughtUpAt", String(a.clock.wallMs())));
    await a.restart(stuck).syncOnce();
    expect(await contentOnRelay(a, id)).toBe("ok");
    await a.sync.syncOnce();
    expect(await contentOnRelay(a, id)).toBe("gone");
  });
});
