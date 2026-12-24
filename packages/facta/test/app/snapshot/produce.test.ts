import { manifestSigningBytes } from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import { produceSnapshot } from "../../../src/app/snapshot/produce.ts";
import { verifySnapshot } from "../../../src/app/snapshot/verify.ts";
import { snapshotDeps } from "../../../src/app/sync/snapshot.ts";
import { buildOp } from "../../../src/app/build-op.ts";
import { commitOps } from "../../../src/app/commit.ts";
import { createSnapshotService } from "../../../src/app/snapshot/index.ts";
import { createSyncService } from "../../../src/app/sync/index.ts";
import { CryptoError, TransportError } from "../../../src/core/ports/index.ts";
import { CTX, SCOPE, type Replica } from "../sync/replica.ts";
import { strangerHeader, useWorld, write } from "../sync/world.ts";
import { makeKey } from "../../contract/transport-world.ts";
import { DAY_MS, joined, latestBlob, openHeads, produce, spyOn, statusOf, syncOver } from "./support.ts";

const listed = async (of: Replica) => (await of.transport.latestSnapshots()).length;

/** How many times the event loop came round while `run` was going. */
async function turnsDuring(run: () => Promise<unknown>): Promise<number> {
  let turns = 0;
  let counting = true;
  const tick = (): void => void setImmediate(() => {
    if (!counting) return;
    turns += 1;
    tick();
  });
  tick();
  await run();
  counting = false;
  return turns;
}

describe("producing a snapshot", () => {
  const world = useWorld();

  async function solo() {
    const { a, b } = await world.pair();
    await write(a, "Use pnpm here");
    await a.sync.syncOnce();
    return { a, b };
  }

  it("includes only applied ops the relay has, and computes heads from those alone", async () => {
    const { a, b } = await solo();
    await strangerHeader(b, makeKey());
    await a.sync.pull();
    const id = (await a.store.memories.heads({}, { limit: 1 })).items[0]!.id;
    await a.memory.update(CTX, { id, text: "Use bun here", source: "manual" }); // unpushed

    await produce(a);
    const blob = await latestBlob(a);
    const unpushed = (await a.store.sync.outbox(a.deviceId, 10)).map((e) => e.opId);
    const held = (await a.store.sync.pending()).map((e) => e.opId);
    expect([unpushed.length, held.length]).toEqual([1, 1]);
    const included = blob.headers.map((h) => h.opId);
    for (const id of [...unpushed, ...held]) expect(included).not.toContain(id);
    expect(openHeads(a, blob).map((ref) => ref.opId)).toEqual([id]);
    expect(blob.manifest.frontier[a.deviceId]).toBe(blob.headers.at(-1)!.hlc);
    expect(blob.manifest.producerDeviceId).toBe(a.deviceId);
  });

  it("references an expired head only while its content is held", async () => {
    const { a } = await solo();
    const id = (await a.memory.remember(CTX, { text: "Old made-up note", scope: SCOPE, source: "agent" })).id;
    const device = { deviceId: a.deviceId, syncGroupId: a.syncGroupId() };
    const expire = { type: "expire/v1" as const, chain: id, cutoff: a.clock.wallMs() + DAY_MS };
    await commitOps(a.store, [buildOp({ clock: a.clock, device }, expire, null)]);
    expect((await a.store.memories.get(id))?.status).toBe("expired");
    await a.sync.syncOnce();
    await produce(a);
    expect(openHeads(a, await latestBlob(a)).map((ref) => ref.opId)).toContain(id);

    await a.store.transact((tx) => tx.ops.dropBody(id));
    await produce(a);
    expect(openHeads(a, await latestBlob(a)).map((ref) => ref.opId)).not.toContain(id);
  });

  it("does not rebuild every hour when the group is over its quota", async () => {
    const { a } = await solo();
    a.clock.advance(31 * DAY_MS);
    world.relay().failNext("putSnapshot", new TransportError("over-quota", "made up", 429));
    await a.sync.syncOnce();
    a.clock.advance(DAY_MS - 1);
    await a.sync.syncOnce();
    expect(await listed(a)).toBe(0);
    a.clock.advance(6 * 3_600_000 + 1);
    await a.sync.syncOnce();
    expect(await listed(a)).toBe(1);
  });

  it("happens after a cycle once the group's first op is 30 days old, then not again", async () => {
    const { a } = await solo();
    await a.sync.syncOnce();
    expect(await listed(a)).toBe(0);
    a.clock.advance(30 * DAY_MS);
    await a.sync.syncOnce();
    expect(await listed(a)).toBe(1);
    a.clock.advance(2 * DAY_MS);
    await a.sync.syncOnce();
    expect(await listed(a)).toBe(1);
  });

  it("counts another device's snapshot as seen", async () => {
    const { a, b } = await solo();
    await b.sync.syncOnce(); // B holds A's memory, so it will not bootstrap
    a.clock.advance(31 * DAY_MS);
    await a.sync.syncOnce();
    b.clock.advance(31 * DAY_MS);
    await b.sync.syncOnce();
    expect(await listed(b)).toBe(1);
  });

  it("is made once per 30 days by a whole idle group, not once by each device", async () => {
    const { a, b } = await solo();
    await b.sync.syncOnce();
    const uploaded = new Set<string>();
    for (let day = 1; day <= 100; day += 1) {
      for (const replica of [a, b]) {
        replica.clock.advance(DAY_MS);
        await replica.sync.syncOnce();
        for (const { id } of await replica.transport.latestSnapshots()) uploaded.add(id);
      }
    }
    // Days 30, 60 and 90: a newer snapshot with no more headers still resets the age.
    expect(uploaded.size).toBe(3);
  });

  it("does not count a listing signed by a key that is not a trusted device's", async () => {
    const { a } = await solo();
    a.clock.advance(31 * DAY_MS);
    const made = await produceSnapshot(snapshotDeps(a.deps()));
    const [real] = await a.transport.latestSnapshots();
    await a.store.transact((tx) => tx.sync.setValue("snapshot.lastSeen", ""));
    const stranger = makeKey();
    const manifest = { ...real!.manifest, producerDeviceId: stranger.publicKey, headerCount: 1_000_000 };
    const forged = { ...real!, manifest, signature: stranger.sign(manifestSigningBytes(manifest)) };
    const inner = a.transport;
    let uploads = 0;
    const spy = spyOn(inner, {
      latestSnapshots: async () => [forged],
      putSnapshot: (id, bytes) => ((uploads += 1), inner.putSnapshot(id, bytes)),
    });
    await syncOver(a, spy.transport).syncOnce();
    expect([made === null, uploads]).toEqual([false, 1]);
  });

  it("waits as long as the relay says after a 429, without failing the cycle", async () => {
    const { a } = await solo();
    a.clock.advance(31 * DAY_MS);
    world.relay().failNext("putSnapshot", new TransportError("rate-limited", "made up", 429, 600_000));
    await a.sync.syncOnce();
    expect(await listed(a)).toBe(0);
    a.clock.advance(599_000);
    await a.sync.syncOnce();
    expect(await listed(a)).toBe(0);
    a.clock.advance(1_001);
    await a.sync.syncOnce();
    expect(await listed(a)).toBe(1);
  });

  it("tries at most once a day plus up to six hours", async () => {
    const { a } = await solo();
    a.clock.advance(31 * DAY_MS);
    await a.sync.syncOnce();
    const next = Number(await a.store.sync.getValue("snapshot.nextProduceAt"));
    const wait = next - a.clock.wallMs();
    expect(wait).toBeGreaterThanOrEqual(DAY_MS);
    expect(wait).toBeLessThan(DAY_MS + 6 * 3_600_000);
  });

  it("skips one that would be too large for the relay", async () => {
    const { a } = await solo();
    expect(await produceSnapshot(snapshotDeps(a.deps()), 100)).toBeNull();
    expect(await listed(a)).toBe(0);
    expect(a.logs).toContainEqual({ event: "snapshot-skipped", why: "too-large" });
  });

  it("is not made by a manual push or pull", async () => {
    const { a } = await solo();
    a.clock.advance(31 * DAY_MS);
    const sync = syncOver(a, a.transport);
    await sync.push();
    await sync.pull();
    expect(await listed(a)).toBe(0);
  });

  it("yields to the event loop while it builds and while another replica verifies", async () => {
    const { a } = await solo();
    for (let i = 0; i < 60; i += 1) await write(a, `Made-up note ${i}`);
    await a.sync.syncOnce();
    const built = await turnsDuring(() => produce(a));
    const blob = await latestBlob(a);
    const context = { crypto: a.crypto, syncGroupId: a.syncGroupId(), recoveryKey: a.crypto.group()!.recovery.signPublicKey };
    let result: unknown;
    const verified = await turnsDuring(async () => (result = await verifySnapshot(blob, { ...context, isRemoved: () => false })));
    expect(result).toHaveProperty("entries");
    // 63 headers, a turn every 25: two per pass over them. Building passes once, verifying three times.
    expect(built).toBeGreaterThanOrEqual(2);
    expect(verified).toBeGreaterThanOrEqual(6);
  });

  it("never fails the cycle when it cannot be built, and says so until it can", async () => {
    const { a } = await solo();
    const failing: Replica["crypto"] = {
      ...a.crypto,
      seal: (input) => {
        if (input.part === "snapshot-heads") throw new CryptoError("too-large", "made up");
        return a.crypto.seal(input);
      },
    };
    const sync = createSyncService({ ...a.deps(), crypto: failing });
    a.clock.advance(31 * DAY_MS);
    await sync.syncOnce();
    expect((await statusOf(a)).snapshot).toMatchObject({ lastProducedAt: null, lastProduceError: "too-large" });

    a.clock.advance(2 * DAY_MS);
    await a.sync.syncOnce();
    expect((await statusOf(a)).snapshot.lastProduceError).toBeNull();
    expect(await listed(a)).toBe(1);
  });

  it("drops that warning once no snapshot is due from this device", async () => {
    const { a, b } = await solo();
    await a.store.transact((tx) => tx.sync.setValue("snapshot.lastProduceError", JSON.stringify("too-large")));
    await b.sync.syncOnce();
    await produce(b);
    a.clock.advance(31 * DAY_MS);
    b.clock.advance(31 * DAY_MS);
    await produce(b);
    await a.sync.syncOnce();
    expect((await statusOf(a)).snapshot.lastProduceError).toBeNull();
  });

  it("does not take a bootstrapped snapshot's future date as the last one seen", async () => {
    const { a, b } = await solo();
    await b.sync.syncOnce();
    b.clock.advance(365 * DAY_MS);
    await produce(b);
    const c = await joined(a, () => world.replica());

    await createSnapshotService(snapshotDeps(c.deps())).maybeBootstrap();

    const seen = JSON.parse((await c.store.sync.getValue("snapshot.lastSeen"))!) as { createdWallMs: number };
    expect(seen.createdWallMs).toBe(c.clock.wallMs());
  });

  it.each([
    ["snapshot.lastSeen", (at: number) => ({ id: "made-up-id", headerCount: 1, createdWallMs: at })],
    ["snapshot.nextProduceAt", (at: number) => at],
  ])("is not stopped for good by a remembered time in the future: %s", async (key, value) => {
    const { a } = await solo();
    const stored = JSON.stringify(value(a.clock.wallMs() + 365 * DAY_MS));
    await a.store.transact((tx) => tx.sync.setValue(key, stored));
    for (let cycle = 0; cycle < 3; cycle += 1) {
      a.clock.advance(31 * DAY_MS);
      await a.sync.syncOnce();
    }
    expect(await listed(a)).toBeGreaterThan(0);
  });

  it("waits at most a day when the relay asks for longer", async () => {
    const { a } = await solo();
    a.clock.advance(31 * DAY_MS);
    world.relay().failNext("putSnapshot", new TransportError("rate-limited", "made up", 429, 10 * DAY_MS));
    await a.sync.syncOnce();
    a.clock.advance(3_600_000);
    await a.sync.syncOnce();
    expect(await listed(a)).toBe(0);
    a.clock.advance(DAY_MS);
    await a.sync.syncOnce();
    expect(await listed(a)).toBe(1);
  });
});
