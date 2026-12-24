import { describe, expect, it, vi } from "vitest";
import type { Transport } from "../../src/core/ports/index.ts";
import { createDaemonSync, type DaemonSync } from "../../src/daemon/sync.ts";
import { FactaConfigSchema, type FactaConfig } from "../../src/home/config.ts";
import { CTX, RELAY, SCOPE, type Replica } from "../app/sync/replica.ts";
import { offline, useWorld } from "../app/sync/world.ts";

/* When a prune may delete or expire: not on a log it has not pulled to the end. */

const silent = { debug() {}, info() {}, warn() {}, error() {}, child: () => silent };
const local: FactaConfig = FactaConfigSchema.parse({});
const relayed: FactaConfig = { ...local, relay: { url: RELAY }, sync: { mode: "manual", intervalSeconds: 30 } };

const daemonSync = (on: Replica, transport: () => Transport, config: FactaConfig = relayed) =>
  createDaemonSync({
    store: on.store,
    crypto: on.crypto,
    endJoinPause: async () => undefined,
    reopenKeys: async () => on.crypto,
    clock: on.clock,
    device: { deviceId: on.deviceId, syncGroupId: on.syncGroupId() },
    config,
    loadConfig: async () => config,
    connect: transport,
    abort: () => undefined,
    indexingBacklog: async () => 0,
    log: silent,
  });

const mayPrune = async (on: Replica, sync: DaemonSync) => on.store.transact(await sync.openLogGate());

describe("the daemon's log gate", () => {
  const world = useWorld();

  it("is allowed without a relay", async () => {
    const { a } = await world.pair();
    expect(await mayPrune(a, daemonSync(a, () => a.transport, local))).toBe(true);
  });

  it("stays shut while a join waits for its check, however far the log was pulled", async () => {
    const { b } = await world.pair();
    const sync = { ...relayed.sync, pendingJoin: { resume: "auto" as const } };

    expect(await mayPrune(b, daemonSync(b, () => b.transport))).toBe(true);
    expect(await mayPrune(b, daemonSync(b, () => b.transport, { ...relayed, sync }))).toBe(false);
  });

  it("waits for a full pull, and stands aside while a pull runs", async () => {
    const { b } = await world.pair();
    await b.store.transact((tx) => tx.sync.setValue("caughtUpGroup", "")); // as if never pulled
    let release = (): void => undefined;
    let gate: Promise<void> | null = null;
    const gated: Transport = {
      ...b.transport,
      pullHeaders: async (since, limit) => (await gate, b.transport.pullHeaders(since, limit)),
    };
    const sync = daemonSync(b, () => gated);
    expect(await mayPrune(b, sync)).toBe(false);
    await sync.pull(true); // a dry run applies nothing
    expect(await mayPrune(b, sync)).toBe(false);
    await sync.pull(false);
    expect(await mayPrune(b, sync)).toBe(true);

    gate = new Promise((resolve) => (release = resolve));
    const pulling = sync.pull(false);
    await vi.waitFor(async () => expect(await mayPrune(b, sync)).toBe(false));
    release();
    await pulling;
    expect(await mayPrune(b, sync)).toBe(true);
  });

  it("does not count a pull that stopped between two pages", async () => {
    const { a, b } = await world.pair();
    await a.memory.remember(CTX, { text: "Use pnpm in this repo", scope: SCOPE, source: "agent" });
    await a.sync.push();
    await b.store.transact((tx) => tx.sync.setValue("caughtUpGroup", ""));
    let pages = 0;
    const cut: Transport = {
      ...b.transport,
      pullHeaders: async (since) => {
        if ((pages += 1) > 1) throw offline();
        return { ...(await b.transport.pullHeaders(since, 1)), more: true };
      },
    };
    const sync = daemonSync(b, () => cut);
    await expect(sync.pull(false)).rejects.toThrow("made up outage");
    expect([pages, await mayPrune(b, sync)]).toEqual([2, false]);
  });

  it("does not count a pull that never reached the last page", async () => {
    const { b } = await world.pair();
    await b.store.transact((tx) => tx.sync.setValue("caughtUpGroup", ""));
    const stuck: Transport = { ...b.transport, pullHeaders: async () => ({ headers: [], more: true }) };
    const sync = daemonSync(b, () => stuck);
    await sync.pull(false);
    expect(await mayPrune(b, sync)).toBe(false);
  });
});
