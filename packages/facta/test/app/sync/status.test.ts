import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { commitOps } from "../../../src/app/commit.ts";
import { markForksSeen } from "../../../src/app/seen-forks.ts";
import { readHeads, readSyncStatus, statusJsonSchema, type SyncStatusDeps } from "../../../src/app/sync/status.ts";
import { remember, revise } from "../../support/ops.ts";
import { CTX, type Replica } from "./replica.ts";
import { offline, TEN_MINUTES, useWorld, write } from "./world.ts";

const IDLE = { state: "idle" as const, lastPushAt: null, lastPullAt: null, nextAttemptAt: null, lastError: null };

const depsFor = (on: Replica, over: Partial<SyncStatusDeps> = {}): SyncStatusDeps => ({
  store: on.store,
  clock: on.clock,
  crypto: on.crypto,
  localDeviceId: on.deviceId,
  relayUrl: "https://relay.example.com",
  mode: "auto",
  loop: IDLE,
  indexingBacklog: () => Promise.resolve(0),
  ...over,
});

const exchange = async (a: Replica, b: Replica): Promise<void> => {
  await a.sync.syncOnce();
  await b.sync.syncOnce();
  await a.sync.syncOnce();
};

describe("readSyncStatus", () => {
  const world = useWorld();

  it("lists pending outbound ops with a 60 character excerpt, and counts past the first 50", async () => {
    const { a } = await world.pair();
    await a.sync.push();
    const id = await write(a, `Use pnpm ${"x".repeat(80)}`);
    const status = await readSyncStatus(depsFor(a));
    expect(status.outbound.count).toBe(1);
    expect(status.outbound.items).toEqual([
      { opId: id, type: "remember/v1", scope: "repo:acme/widgets", excerpt: `Use pnpm ${"x".repeat(51)}`, at: new Date(a.clock.wallMs()).toISOString() },
    ]);
    for (let n = 0; n < 55; n++) await a.memory.pin(CTX, { id, value: n % 2 === 0 });
    const many = await readSyncStatus(depsFor(a));
    expect([many.outbound.count, many.outbound.items.length]).toEqual([56, 50]);
  });

  it("shows a held op with the device name from its DeviceAdd and the clock offset", async () => {
    const { a, b } = await world.pair();
    a.clock.advance(TEN_MINUTES);
    const id = await write(a);
    await a.sync.push();
    await b.sync.pull();
    const status = await readSyncStatus(depsFor(b));
    expect(status.held).toEqual([
      {
        opId: id,
        deviceId: a.deviceId,
        deviceName: "test laptop",
        reason: "clock-ahead",
        clockOffsetMs: TEN_MINUTES,
        since: new Date(b.clock.wallMs()).toISOString(),
      },
    ]);
    expect(status.inbound).toEqual({ awaitingBody: 0 });
  });

  it("counts inbound ops waiting for their bodies", async () => {
    const { a, b } = await world.pair();
    await write(a);
    world.relay().failNext("putBody", offline());
    await expect(a.sync.push()).rejects.toThrow();
    await b.sync.pull();
    const status = await readSyncStatus(depsFor(b));
    expect(status.inbound).toEqual({ awaitingBody: 1 });
    expect(status.held.map((h) => h.reason)).toEqual(["awaiting-body"]);
  });

  it("lists a fork until it is marked seen", async () => {
    const { a, b } = await world.pair();
    const id = await write(a);
    await exchange(a, b);
    a.clock.advance(1000);
    await a.memory.update(CTX, { id, text: "Use pnpm 9", source: "manual" });
    b.clock.advance(2000);
    await b.memory.update(CTX, { id, text: "Use bun", source: "manual" });
    await exchange(a, b);

    const [fork] = (await readSyncStatus(depsFor(a))).forks;
    expect((await readSyncStatus(depsFor(a))).totals.forks).toBe(1);
    expect(fork).toMatchObject({ componentId: id, seen: false });
    expect((await readSyncStatus(depsFor(a))).forks[0]?.seen).toBe(false); // reading is not seeing
    await markForksSeen(a.store, [fork!.demotedId]);
    await markForksSeen(a.store, [fork!.demotedId]);
    expect((await readSyncStatus(depsFor(a))).forks).toEqual([{ ...fork, seen: true }]);
    expect(JSON.parse((await a.store.sync.getValue("seenForks")) as string)).toEqual([fork?.demotedId]);
  });

  it("lists the forks not seen yet first, also past the first 500", async () => {
    const a = await world.replica();
    const ops = Array.from({ length: 501 }, () => {
      const created = remember();
      return [created, revise(created.opId), revise(created.opId)];
    }).flat();
    await commitOps(a.store, ops);
    const first = await readSyncStatus(depsFor(a));
    expect([first.forks.length, first.totals.forks]).toEqual([500, 501]);
    await markForksSeen(a.store, first.forks.map((fork) => fork.demotedId));

    const next = await readSyncStatus(depsFor(a));
    expect(next.forks.filter((fork) => !fork.seen)).toHaveLength(1);
    expect(next.forks[0]?.seen).toBe(false);
  });

  it("does not persist anything when only read", async () => {
    const { a } = await world.pair();
    await readSyncStatus(depsFor(a));
    expect(await a.store.sync.getValue("seenForks")).toBeUndefined();
  });

  it("lists a version a Forget removed without its author having seen it", async () => {
    const { a, b } = await world.pair();
    const id = await write(a);
    await exchange(a, b);
    b.clock.advance(1000);
    const revised = await b.memory.update(CTX, { id, text: "Use bun", source: "manual" });
    a.clock.advance(2000);
    await a.memory.forget(CTX, { id });
    await exchange(a, b);
    const [dropped] = (await readSyncStatus(depsFor(b))).droppedVersions;
    expect((await readSyncStatus(depsFor(b))).totals.droppedVersions).toBe(1);
    expect(dropped).toMatchObject({ versionId: revised.id, forgottenBy: "test laptop", at: new Date(a.clock.wallMs()).toISOString() });
    expect((await b.store.ops.header(dropped!.forgetOpId))?.type).toBe("forget/v1");
  });

  it("is off without a relay, and keeps what the daemon passes in otherwise", async () => {
    const { a } = await world.pair();
    const off = await readSyncStatus(depsFor(a, { relayUrl: null, mode: "off" }));
    expect([off.mode, off.state, off.relayUrl]).toEqual(["off", "off", null]);
    const loop = { state: "offline" as const, lastPushAt: null, lastPullAt: null, nextAttemptAt: "2026-01-01T00:00:00.000Z", lastError: "made up" };
    const status = await readSyncStatus(depsFor(a, { loop, indexingBacklog: () => Promise.resolve(3) }));
    expect(status).toMatchObject({ ...loop, mode: "auto", indexingBacklog: 3 });
    expect(status.frontier).toEqual(await a.store.ops.frontier());
  });

  it("counts the held and rejected ops its capped lists leave out", async () => {
    const { a, b } = await world.pair();
    const id = await write(a);
    await a.sync.push();
    const header = (await a.store.ops.header(id))!;
    const signed = (await a.store.sync.envelope(id))!.header;
    await b.store.transact((tx) => {
      for (let n = 0; n < 510; n++) {
        const opId = `${header.opId.slice(0, 24)}${String(n).padStart(12, "0")}`;
        const entry = { opId, deviceId: a.deviceId, header: { ...signed, opId }, op: null, envelope: null };
        tx.sync.putPending({ ...entry, reason: { kind: "unknown-signer" }, firstSeenAt: 1, nextAttemptAt: 1 });
        tx.sync.recordRejected({ opId, deviceId: a.deviceId, why: "conflict", at: n });
      }
    });
    const status = await readSyncStatus(depsFor(b));
    expect([status.held.length, status.rejected.length]).toEqual([500, 500]);
    expect(status.totals).toEqual({ held: 510, rejected: 510, forks: 0, droppedVersions: 0, ignoredAfterResync: 0 });
  });

  it("gives two converged replicas the same heads, and a pin changes the digest", async () => {
    const { a, b } = await world.pair();
    const id = await write(a);
    await exchange(a, b);
    const heads = await readHeads(depsFor(a));
    expect(await readHeads(depsFor(b))).toEqual(heads);
    expect(heads).toEqual({ count: 1, digest: createHash("sha256").update(`${id}:u`).digest("hex") });
    await a.memory.pin(CTX, { id, value: true });
    expect((await readHeads(depsFor(a))).digest).toBe(createHash("sha256").update(`${id}:p`).digest("hex"));
    expect(statusJsonSchema.safeParse({ sync: await readSyncStatus(depsFor(a)), heads }).success).toBe(true);
  });

  it("counts every head past one store page", async () => {
    const { a } = await world.pair();
    for (let n = 0; n < 205; n++) await a.memory.remember(CTX, { text: `fact number ${n} zq${n}`, scope: `repo:acme/r${n}`, source: "manual" });
    expect((await readHeads(depsFor(a))).count).toBe(205);
  });
});
